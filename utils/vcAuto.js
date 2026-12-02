'use strict';

/**
 * /vc-auto のコアロジック (utils/vcAuto.js)
 *
 * ■ 仕組み
 *  - 「待機VC(head)」に人が入る
 *      → 同名の新しい待機VCを複製して作成（次の人のため）
 *      → 入った人専用の設定チャンネル「VC名-username」を作成し、設定パネルを設置
 *      → このVCは「使用中(session)」になる
 *  - 使用中VCから全員(人間)がいなくなる
 *      VCのチャット履歴と設定チャンネルを /export と同じ形式でテキスト化し、管理者DM・指定チャンネル・作成者DMに送信
 *      → 参加していたVCと設定チャンネルを削除
 */

const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    EmbedBuilder,
    AttachmentBuilder,
    OverwriteType,
    PermissionFlagsBits,
    UserSelectMenuBuilder,
} = require('discord.js');
const { fetchAllMessages, formatMessagesToText } = require('./export');
const { sendLog } = require('./permissions');
const { VC_AUTO_EXPORT_CHANNEL_ID, VC_AUTO_DM_OWNER } = require('../config');

const COLLECTION = 'vc_auto';

/** @type {Map<string, object>} vcId → { kind: 'head'|'starting'|'session'|'cleaning', guildId, ownerId?, ownerUsername?, textChannelId?, panelMessageId? } */
const channels = new Map();
/** 後片付け中のVC（二重実行防止） */
const cleaning = new Set();
let cacheLoaded = false;

const MAX_FILE_BYTES = 8 * 1024 * 1024; // DM添付の上限(10MB)に収まるよう分割する

// ─── Botに必要なサーバー権限 ───────────────────────────────────
const REQUIRED_GUILD_PERMS = [
    ['ViewChannel',        'チャンネルを見る'],
    ['ManageChannels',     'チャンネルの管理'],
    ['ManageRoles',        'ロールの管理'],
    ['Connect',            '接続'],
    ['SendMessages',       'メッセージを送信'],
    ['ReadMessageHistory', 'メッセージ履歴を読む'],
    ['EmbedLinks',         '埋め込みリンク'],
    ['AttachFiles',        'ファイルを添付'],
];

/**
 * Botに不足しているサーバー権限（日本語名）を返す。空配列なら問題なし
 * @param {import('discord.js').Guild} guild
 * @returns {string[]}
 */
function getMissingGuildPerms(guild) {
    const me = guild.members.me;
    if (!me) return REQUIRED_GUILD_PERMS.map(([, ja]) => ja);
    return REQUIRED_GUILD_PERMS
        .filter(([flag]) => !me.permissions.has(PermissionFlagsBits[flag]))
        .map(([, ja]) => ja);
}

// ─── キャッシュ / Firestore ────────────────────────────────────

/**
 * 起動時にFirestoreから管理対象VCを読み込む
 * @param {import('firebase-admin').firestore.Firestore} db
 */
async function loadVcAutoCache(db) {
    const snap = await db.collection(COLLECTION).get();
    channels.clear();
    snap.forEach(doc => channels.set(doc.id, { ...doc.data() }));
    cacheLoaded = true;
    console.log(`[vc-auto] 管理対象VCを ${channels.size} 件読み込みました`);
}

async function removeEntry(db, vcId) {
    channels.delete(vcId);
    await db.collection(COLLECTION).doc(vcId).delete().catch(e => console.error('[vc-auto] Firestore削除エラー:', e));
}

/** 管理中のエントリを取得する */
function getEntry(vcId) {
    return channels.get(vcId) ?? null;
}

/** 使用中(session)のエントリだけを取得する */
function getSession(vcId) {
    const e = channels.get(vcId);
    return e && e.kind === 'session' ? e : null;
}

/** 指定サーバーの管理対象VC一覧 */
function listEntries(guildId) {
    return [...channels.entries()]
        .filter(([, e]) => e.guildId === guildId)
        .map(([vcId, e]) => ({ vcId, ...e }));
}

/**
 * VCを待機VC(head)として登録する
 * @returns {Promise<'ok'|'exists'>}
 */
async function registerHead(db, vc) {
    if (channels.has(vc.id)) return 'exists';
    const data = { guildId: vc.guild.id, kind: 'head', createdAtMs: Date.now() };
    await db.collection(COLLECTION).doc(vc.id).set(data);
    channels.set(vc.id, { ...data });
    return 'ok';
}

/**
 * 待機VCの登録を解除する（VC自体は削除しない）
 * @param {string} guildId
 * @param {string} [onlyVcId] 指定時はそのVCだけ解除
 * @returns {Promise<number>} 解除した件数
 */
async function unregisterHeads(db, guildId, onlyVcId) {
    const targets = listEntries(guildId).filter(e => e.kind === 'head' && (!onlyVcId || e.vcId === onlyVcId));
    for (const t of targets) await removeEntry(db, t.vcId);
    return targets.length;
}

// ─── 共通ヘルパー ──────────────────────────────────────────────

function humanCount(vc) {
    if (!vc || !vc.members) return 0;
    return vc.members.filter(m => !m.user?.bot).size;
}

/** 絵文字などのサロゲートペアを壊さずに指定文字数で切り詰める */
function safeSlice(str, maxChars) {
    return Array.from(str).slice(0, maxChars).join('');
}

/** チャンネルを取得する。存在しない(10003)場合だけ null、その他のエラーは投げ直す */
async function fetchChannelOrNull(guild, id) {
    if (!id) return null;
    try {
        return await guild.channels.fetch(id);
    } catch (e) {
        if (e.code === 10003) return null;
        throw e;
    }
}

/** 通信が固まっても処理が止まり続けないよう、一定時間で打ち切る */
function withTimeout(promise, ms, label = '処理') {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}がタイムアウトしました(${ms / 1000}秒)`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function jstStamp() {
    const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
    return d.toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{4})$/, '$1-$2');
}

function splitByBytes(text, maxBytes) {
    if (Buffer.byteLength(text, 'utf-8') <= maxBytes) return [text];
    const out = [];
    let cur = [];
    let size = 0;
    for (const line of text.split('\n')) {
        const b = Buffer.byteLength(line, 'utf-8') + 1;
        if (size + b > maxBytes && cur.length) {
            out.push(cur.join('\n'));
            cur = [];
            size = 0;
        }
        cur.push(line);
        size += b;
    }
    if (cur.length) out.push(cur.join('\n'));
    return out;
}

// ─── 設定パネル ────────────────────────────────────────────────

/** VCの現在の設定状態（ロック / 非表示 / 人数制限）を権限から読み取る */
function readState(vc) {
    const ow = vc.permissionOverwrites.cache.get(vc.guild.id);
    return {
        name: vc.name,
        locked: !!ow?.deny.has(PermissionFlagsBits.Connect),
        hidden: !!ow?.deny.has(PermissionFlagsBits.ViewChannel),
        limit: vc.userLimit ?? 0,
    };
}

/**
 * 設定パネル（Embed＋ボタン＋ユーザー選択）を作る
 * ※ 権限変更直後はキャッシュが追いつかないため、state を上書き指定できる
 */
function buildPanelPayload(vc, session, state = readState(vc)) {
    const embed = new EmbedBuilder()
        .setTitle(`🎙️ ${state.name} 設定パネル`)
        .setDescription(
            'このVCの設定を変更できます（操作できるのは作成者とチャンネル管理権限を持つ人のみ）。\n' +
            '通話から全員がいなくなると、チャット履歴がエクスポートされて作成者と管理者に送信され、VCとこのチャンネルは自動で削除されます。'
        )
        .addFields(
            { name: '作成者',       value: `<@${session.ownerId}>`,                         inline: true },
            { name: 'ボイスチャンネル', value: `<#${vc.id}>`,                                inline: true },
            { name: '\u200b',       value: '\u200b',                                         inline: true },
            { name: '🔒 ロック',     value: state.locked ? 'ON（新規参加不可）' : 'OFF',     inline: true },
            { name: '👁️ 表示',       value: state.hidden ? '非表示' : '表示中',               inline: true },
            { name: '👥 人数制限',   value: state.limit ? `${state.limit}人` : '無制限',      inline: true },
        )
        .setColor(state.locked ? 0xE74C3C : 0x2ECC71);

    const buttons = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`vca_lock_${vc.id}`)
            .setLabel(state.locked ? 'ロック解除' : 'ロック')
            .setEmoji(state.locked ? '🔓' : '🔒')
            .setStyle(state.locked ? ButtonStyle.Danger : ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(`vca_hide_${vc.id}`)
            .setLabel(state.hidden ? '表示する' : '非表示')
            .setEmoji(state.hidden ? '👁️' : '🙈')
            .setStyle(state.hidden ? ButtonStyle.Danger : ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(`vca_limit_${vc.id}`)
            .setLabel('人数制限')
            .setEmoji('👥')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(`vca_rename_${vc.id}`)
            .setLabel('名前変更')
            .setEmoji('✏️')
            .setStyle(ButtonStyle.Secondary),
    );

    const permitRow = new ActionRowBuilder().addComponents(
        new UserSelectMenuBuilder()
            .setCustomId(`vca_permit_${vc.id}`)
            .setPlaceholder('✅ 参加を許可するユーザーを選択（ロック中・非表示中でも入れる）')
            .setMinValues(1)
            .setMaxValues(5)
    );

    const kickRow = new ActionRowBuilder().addComponents(
        new UserSelectMenuBuilder()
            .setCustomId(`vca_kick_${vc.id}`)
            .setPlaceholder('🚪 追放するユーザーを選択（切断＋再参加を禁止）')
            .setMinValues(1)
            .setMaxValues(5)
    );

    return { embeds: [embed], components: [buttons, permitRow, kickRow] };
}

/** 設定チャンネルのパネルメッセージを最新状態に更新する */
async function refreshPanel(guild, session, vc, overrides = {}) {
    try {
        const text = await fetchChannelOrNull(guild, session.textChannelId);
        if (!text) return;
        const msg = await text.messages.fetch(session.panelMessageId);
        await msg.edit(buildPanelPayload(vc, session, { ...readState(vc), ...overrides }));
    } catch (e) {
        console.error('[vc-auto] パネル更新に失敗:', e.message);
    }
}

// ─── セッション開始 ────────────────────────────────────────────

/**
 * 待機VCに人が入ったときの処理（次の待機VC作成・設定チャンネル作成・パネル設置）
 * 呼び出し元で entry.kind を 'starting' にしてから呼ぶこと
 */
async function startSession(vc, member, client, db, entry) {
    const guild = vc.guild;
    const botId = client.user.id;
    const ownerId = member.id;
    const ownerUsername = member.user.username;
    let nextHead = null;
    let textChannel = null;

    try {
      await withTimeout((async () => {
        const missing = getMissingGuildPerms(guild);
        if (missing.length > 0) {
            throw new Error(`Botの権限が不足しています: ${missing.join('、')}`);
        }

        // 1) 次の人のために同名の待機VCを複製（権限を触る前に複製して、元の設定をそのまま引き継ぐ）
        nextHead = await vc.clone({
            rtcRegion: vc.rtcRegion,
            videoQualityMode: vc.videoQualityMode,
            reason: `VC自動作成: ${ownerUsername} が参加したため次の待機VCを作成`,
        });

        // 2) このVCの権限: Bot（非表示にしても管理できるように）と作成者（ロック・非表示でも入れるように）
        await vc.permissionOverwrites.edit(botId, {
            ViewChannel: true,
            Connect: true,
            ManageChannels: true,
            ManageRoles: true,
            ReadMessageHistory: true,
        }, { type: OverwriteType.Member });
        await vc.permissionOverwrites.edit(ownerId, {
            ViewChannel: true,
            Connect: true,
        }, { type: OverwriteType.Member });

        // 3) 設定チャンネル「VC名-username」（サロゲートペアを壊さない切り詰め）
        const safeChannelName = safeSlice(`${vc.name}-${ownerUsername}`, 95) || 'vc-settings';
        textChannel = await guild.channels.create({
            name: safeChannelName,
            type: ChannelType.GuildText,
            parent: vc.parentId ?? undefined,
            topic: `${vc.name} の設定パネル（作成者: ${ownerUsername}）`,
            permissionOverwrites: [
                { id: guild.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
                {
                    id: botId,
                    type: OverwriteType.Member,
                    allow: [
                        PermissionFlagsBits.ViewChannel,
                        PermissionFlagsBits.SendMessages,
                        PermissionFlagsBits.ReadMessageHistory,
                        PermissionFlagsBits.EmbedLinks,
                        PermissionFlagsBits.AttachFiles,
                        PermissionFlagsBits.ManageChannels,
                    ],
                },
                {
                    id: ownerId,
                    type: OverwriteType.Member,
                    allow: [
                        PermissionFlagsBits.ViewChannel,
                        PermissionFlagsBits.SendMessages,
                        PermissionFlagsBits.ReadMessageHistory,
                        PermissionFlagsBits.EmbedLinks,
                        PermissionFlagsBits.AttachFiles,
                    ],
                },
            ],
            reason: `VC自動作成: ${ownerUsername} の設定チャンネル`,
        });

        // 4) 設定パネルを設置
        const session = {
            guildId: guild.id,
            kind: 'session',
            ownerId,
            ownerUsername,
            textChannelId: textChannel.id,
            panelMessageId: null,
            createdAtMs: Date.now(),
        };
        const panelMsg = await textChannel.send({
            content: `<@${ownerId}>`,
            ...buildPanelPayload(vc, session),
        });
        session.panelMessageId = panelMsg.id;

        // 5) 状態を保存（2件まとめて）
        const col = db.collection(COLLECTION);
        const headData = { guildId: guild.id, kind: 'head', createdAtMs: Date.now() };
        const batch = db.batch();
        batch.set(col.doc(vc.id), session);
        batch.set(col.doc(nextHead.id), headData);
        await batch.commit();

        channels.set(vc.id, session);
        channels.set(nextHead.id, { ...headData });
      })(), 90 * 1000, 'セッション開始');
    } catch (err) {
        console.error('[vc-auto] セッション開始に失敗:', err);
        await nextHead?.delete('VC自動作成: 失敗のためロールバック').catch(() => {});
        await textChannel?.delete('VC自動作成: 失敗のためロールバック').catch(() => {});
        entry.kind = 'head';

        sendLog(guild, new EmbedBuilder()
            .setTitle('⚠️ VC自動作成 失敗ログ')
            .addFields(
                { name: '対象VC', value: `${vc}`,                                inline: true },
                { name: '参加者', value: `${member}`,                            inline: true },
                { name: '理由',   value: `\`${String(err.message).slice(0, 900)}\``, inline: false },
            )
            .setColor(0xE67E22)
            .setTimestamp(),
            db
        );
        return;
    }

    sendLog(guild, new EmbedBuilder()
        .setTitle('🎙️ VC自動作成ログ')
        .addFields(
            { name: '作成者',     value: `${member}`,        inline: true },
            { name: 'VC',         value: `${vc}`,            inline: true },
            { name: '設定チャンネル', value: `${textChannel}`, inline: true },
            { name: '日時',       value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false },
        )
        .setColor(0x3498DB)
        .setTimestamp(),
        db
    );

    // 準備中に参加者が全員抜けていた場合は、最新のチャンネル情報を取得して後片付けする
    const latestVc = guild.channels.cache.get(vc.id) ?? await fetchChannelOrNull(guild, vc.id);
    if (!latestVc || humanCount(latestVc) === 0) {
        await cleanupSession(client, db, vc.id);
    }
}

// ─── セッション終了（エクスポート → DM → 削除）────────────────

async function exportChannel(channel, guild, label, title, excludeIds = []) {
    if (!channel || !channel.isTextBased()) return null;
    try {
        const all = await withTimeout(fetchAllMessages(channel), 120 * 1000, 'メッセージ取得');
        const messages = all.filter(m => !excludeIds.includes(m.id));
        if (messages.length === 0) return { label, title, count: 0, text: null };
        return { label, title, count: messages.length, text: formatMessagesToText(messages, channel, guild) };
    } catch (e) {
        console.error(`[vc-auto] ${title}のエクスポートに失敗:`, e);
        return { label, title, count: 0, text: null, error: true };
    }
}

function buildAttachments(exp, stamp) {
    const chunks = splitByBytes(exp.text, MAX_FILE_BYTES);
    return chunks.map((chunk, i) => new AttachmentBuilder(Buffer.from(chunk, 'utf-8'), {
        name: chunks.length > 1 ? `${exp.label}_${stamp}_part${i + 1}.txt` : `${exp.label}_${stamp}.txt`,
    }));
}

/** 1通目に本文、以降は1ファイルずつ別メッセージで送る（添付容量の上限対策） */
async function sendFiles(target, content, files) {
    if (files.length === 0) {
        await target.send({ content });
        return;
    }
    await target.send({ content, files: [files[0]] });
    for (const f of files.slice(1)) await target.send({ files: [f] });
}

/**
 * エクスポートを各送信先へ送る。どれか1つが失敗しても他は送る
 * @returns {Promise<{label: string, ok: boolean}[]>}
 */
async function deliverExport(client, session, content, files) {
    const results = [];
    const attempt = async (label, fn) => {
        try {
            await withTimeout(fn(), 60 * 1000, `${label}への送信`);
            results.push({ label, ok: true });
        } catch (e) {
            console.error(`[vc-auto] ${label}への送信に失敗:`, e.message);
            results.push({ label, ok: false });
        }
    };

    const adminId = process.env.ADMIN_USER_ID;
    if (adminId) {
        await attempt('管理者DM', async () => {
            const admin = await client.users.fetch(adminId);
            await sendFiles(admin, content, files);
        });
    } else {
        console.error('[vc-auto] 環境変数 ADMIN_USER_ID が未設定のため、管理者DMは送信しません');
    }

    if (VC_AUTO_EXPORT_CHANNEL_ID) {
        await attempt('指定チャンネル', async () => {
            const ch = await client.channels.fetch(VC_AUTO_EXPORT_CHANNEL_ID);
            if (!ch || !ch.isTextBased()) throw new Error('指定チャンネルがテキストチャンネルではありません');
            await sendFiles(ch, content, files);
        });
    }

    if (VC_AUTO_DM_OWNER && session.ownerId !== adminId) {
        await attempt('作成者DM', async () => {
            const owner = await client.users.fetch(session.ownerId);
            await sendFiles(owner, content, files);
        });
    }

    return results;
}

/**
 * 使用中VCの後片付け: /export相当の出力 → 管理者DM・指定チャンネル・作成者DMへ送信 → VCと設定チャンネルを削除
 */
async function cleanupSession(client, db, vcId) {
    const session = channels.get(vcId);
    if (!session || session.kind !== 'session' || cleaning.has(vcId)) return;

    cleaning.add(vcId);
    const prevKind = session.kind;
    session.kind = 'cleaning'; // 後片付け中の競合防止

    try {
        const guild = client.guilds.cache.get(session.guildId) ?? await client.guilds.fetch(session.guildId).catch(() => null);
        if (!guild) {
            await removeEntry(db, vcId);
            return;
        }

        const vc = await fetchChannelOrNull(guild, vcId);
        const textChannel = await fetchChannelOrNull(guild, session.textChannelId);
        const vcName = vc?.name ?? '（削除済みのVC）';

        // 1) エクスポート（VCのチャット / 設定チャンネル。パネル自体は除外）
        const exports = [];
        const vcExport = await exportChannel(vc, guild, 'vc-chat', 'VCのチャット');
        if (vcExport) exports.push(vcExport);
        const textExport = await exportChannel(textChannel, guild, 'panel-channel', '設定チャンネル', [session.panelMessageId]);
        if (textExport) exports.push(textExport);

        const stamp = jstStamp();
        const files = exports.filter(e => e.text).flatMap(e => buildAttachments(e, stamp));
        const summary = exports
            .map(e => `・${e.title}: ${e.error ? '取得に失敗しました' : `${e.count} 件`}`)
            .join('\n');

        // 2) 送信（①管理者DM ②指定チャンネル ③設定時のみ作成者DM）
        const ownerLabel = `${session.ownerUsername}（ID: ${session.ownerId}）`;
        const sendContent =
            `🎙️ **${guild.name}** の **${vcName}** の通話が終了したため、チャット履歴をエクスポートしました。\n` +
            `作成者: ${ownerLabel}\n` +
            `${summary || '・エクスポート対象なし'}\n` +
            (files.length === 0 ? 'メッセージがなかったため、ファイルはありません。\n' : '') +
            'このVCと設定チャンネルは自動で削除されます。';

        const results = await deliverExport(client, session, sendContent, files);
        const delivered = results.some(r => r.ok);

        // どこにも届かなかった場合は、履歴を失わないよう設定チャンネルに残す（VCだけ削除する）
        let keepTextChannel = false;
        if (!delivered && files.length > 0 && textChannel) {
            try {
                await withTimeout(sendFiles(
                    textChannel,
                    `⚠️ エクスポートを送信できなかったため、このチャンネルに投稿しました。\n` +
                    `保存したら、このチャンネルは手動で削除してください。\n${summary}`,
                    files
                ), 60 * 1000, '設定チャンネルへの投稿');
                keepTextChannel = true;
            } catch (e) {
                console.error('[vc-auto] 設定チャンネルへの投稿にも失敗:', e.message);
            }
        }

        // 3) 処理中に誰かが戻ってきていたら削除しない（最新のキャッシュを再取得して確認）
        const latestVc = guild.channels.cache.get(vcId) ?? await fetchChannelOrNull(guild, vcId);
        if (latestVc && humanCount(latestVc) > 0) {
            console.log('[vc-auto] 再参加を検知したため削除を中止しました:', vcId);
            session.kind = prevKind;
            return;
        }

        // 4) 削除
        if (latestVc) {
            await latestVc.delete('VC自動作成: 通話終了のため削除').catch(e => console.error('[vc-auto] VC削除エラー:', e.message));
        }
        if (textChannel && !keepTextChannel) {
            await textChannel.delete('VC自動作成: 通話終了のため削除').catch(e => console.error('[vc-auto] 設定チャンネル削除エラー:', e.message));
        }
        await removeEntry(db, vcId);

        sendLog(guild, new EmbedBuilder()
            .setTitle('🧹 VC自動削除ログ')
            .addFields(
                { name: '作成者',   value: `<@${session.ownerId}>`,                      inline: true },
                { name: 'VC名',     value: vcName,                                       inline: true },
                { name: 'エクスポート送信', value: results.length ? results.map(r => `${r.ok ? '✅' : '❌'} ${r.label}`).join('\n') : '❌ 送信先が設定されていません', inline: true },
                { name: '日時',     value: `<t:${Math.floor(Date.now() / 1000)}:F>`,     inline: false },
            )
            .setColor(0x95A5A6)
            .setTimestamp(),
            db
        );
    } catch (err) {
        console.error('[vc-auto] 後片付けでエラー（削除せず中断）:', err);
        session.kind = prevKind;
    } finally {
        cleaning.delete(vcId);
    }
}

// ─── イベントハンドラ ──────────────────────────────────────────

/**
 * voiceStateUpdate イベントを処理する
 * @param {import('discord.js').VoiceState} oldState
 * @param {import('discord.js').VoiceState} newState
 */
async function handleVoiceStateUpdate(oldState, newState, client, db) {
  try {
    if (!cacheLoaded) return;
    // ミュートや画面共有などチャンネル移動を伴わない変化は無視
    if (oldState.channelId === newState.channelId) return;

    // 退出: 使用中VCから人間が全員いなくなったら後片付け
    if (oldState.channelId) {
        const e = channels.get(oldState.channelId);
        if (e && e.kind === 'session') {
            const vc = oldState.guild.channels.cache.get(oldState.channelId)
                ?? await fetchChannelOrNull(oldState.guild, oldState.channelId);
            if (!vc || humanCount(vc) === 0) {
                cleanupSession(client, db, oldState.channelId)
                    .catch(err => console.error('[vc-auto] cleanup error:', err));
            }
        }
    }

    // 参加: 待機VCに入ったら新セッション開始（同時参加は先着1名だけが作成者になる）
    if (newState.channelId && newState.member && !newState.member.user.bot) {
        const e = channels.get(newState.channelId);
        if (e && e.kind === 'head') {
            const vc = newState.channel ?? await fetchChannelOrNull(newState.guild, newState.channelId);
            if (!vc) return;
            e.kind = 'starting'; // await より前に切り替えて二重起動を防ぐ
            startSession(vc, newState.member, client, db, e)
                .catch(err => {
                    console.error('[vc-auto] start error:', err);
                    e.kind = 'head';
                });
        }
    }
  } catch (err) {
    console.error('[vc-auto] voiceStateUpdate処理エラー:', err);
  }
}

/**
 * channelDelete イベントを処理する（管理者がVCを手動削除した場合の掃除）
 * @param {import('discord.js').DMChannel|import('discord.js').GuildChannel} channel
 */
async function handleChannelDelete(channel, client, db) {
    if (!cacheLoaded) return;
    const e = channels.get(channel.id);
    if (!e) return;

    if (e.kind === 'head') {
        await removeEntry(db, channel.id);
        console.log('[vc-auto] 待機VCが削除されたため登録を解除しました:', channel.id);
    } else if (e.kind === 'session') {
        await cleanupSession(client, db, channel.id);
    }
}

/**
 * 起動時の整合性チェック（Bot停止中に終わった通話の後片付け・消えた待機VCの登録解除）
 */
async function reconcileVcAutoSessions(client, db) {
    for (const [vcId, e] of [...channels]) {
        try {
            const guild = client.guilds.cache.get(e.guildId);
            if (!guild) continue;
            const vc = await fetchChannelOrNull(guild, vcId);

            if (e.kind === 'head') {
                if (!vc) await removeEntry(db, vcId);
            } else if (e.kind === 'session' || e.kind === 'starting') {
                if (!vc || humanCount(vc) === 0) {
                    e.kind = 'session';
                    await cleanupSession(client, db, vcId);
                }
            }
        } catch (err) {
            console.error('[vc-auto] 整合性チェックでエラー:', vcId, err.message);
        }
    }
}

module.exports = {
    COLLECTION,
    getMissingGuildPerms,
    loadVcAutoCache,
    getEntry,
    getSession,
    listEntries,
    registerHead,
    unregisterHeads,
    readState,
    buildPanelPayload,
    refreshPanel,
    humanCount,
    handleVoiceStateUpdate,
    handleChannelDelete,
    reconcileVcAutoSessions,
};
