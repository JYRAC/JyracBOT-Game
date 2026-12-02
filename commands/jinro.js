'use strict';

const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    UserSelectMenuBuilder,
    StringSelectMenuBuilder,
    MessageFlags,
} = require('discord.js');
const {
    ROLE_INFO,
    WIN_CONDITIONS,
    MIN_PLAYERS,
    MAX_PLAYERS,
    NIGHT_ACTION_ROLES,
    NIGHT_ACTION_PROMPT,
    VOTE_EMOJIS,
    buildRolePool,
    seerJudge,
    mediumJudge,
} = require('../utils/jinro');

// ─── 定数定義 ──────────────────────────────────────────────
const COLLECTION_NAME = 'jinro_sessions';
const SKIP_EMOJI = '🚫';
const SKIP_VALUE = 'SKIP';

// ─── Firestore & Memory セッション管理 ──────────────────────────────
async function getSession(db, sid, jinroSessions) {
    if (jinroSessions && jinroSessions.has(sid)) {
        return jinroSessions.get(sid);
    }
    if (!db || typeof db.collection !== 'function') return null;
    try {
        const doc = await db.collection(COLLECTION_NAME).doc(sid).get();
        if (!doc.exists) return null;
        const data = doc.data();
        const session = {
            gmId: data.gmId,
            subGmIds: new Set(data.subGmIds || []),
            guildId: data.guildId,
            players: new Set(data.players || []),
            distributed: data.distributed || false,
            manualAssignments: new Map(Object.entries(data.manualAssignments || {})),
            manualIndex: data.manualIndex || 0,
            alive: new Set(data.alive || []),
            assignments: new Map(Object.entries(data.assignments || {})),
            phase: data.phase || 'standby',
            nightActions: new Map(Object.entries(data.nightActions || {})),
            nightLog: data.nightLog || [],
            votes: new Map(Object.entries(data.votes || {})),
            voteOrder: data.voteOrder || [],
            round: data.round || 1,
        };
        if (jinroSessions) {
            jinroSessions.set(sid, session);
        }
        return session;
    } catch (e) {
        console.error('[jinro] セッション取得エラー:', e);
        return null;
    }
}

async function saveSession(db, sid, session, jinroSessions) {
    if (jinroSessions) {
        jinroSessions.set(sid, session);
    }
    if (!db || typeof db.collection !== 'function') return;
    try {
        const data = {
            gmId: session.gmId,
            subGmIds: [...(session.subGmIds || [])],
            guildId: session.guildId,
            players: [...session.players],
            distributed: session.distributed,
            manualAssignments: Object.fromEntries(session.manualAssignments),
            manualIndex: session.manualIndex,
            alive: [...(session.alive || [])],
            assignments: Object.fromEntries(session.assignments || new Map()),
            phase: session.phase || 'standby',
            nightActions: Object.fromEntries(session.nightActions || new Map()),
            nightLog: session.nightLog || [],
            votes: Object.fromEntries(session.votes || new Map()),
            voteOrder: session.voteOrder || [],
            round: session.round || 1,
            updatedAt: Date.now(),
        };
        await db.collection(COLLECTION_NAME).doc(sid).set(data);
    } catch (e) {
        console.error('[jinro] セッション保存エラー:', e);
    }
}

async function deleteSession(db, sid, jinroSessions) {
    if (jinroSessions) {
        jinroSessions.delete(sid);
    }
    if (!db || typeof db.collection !== 'function') return;
    try {
        await db.collection(COLLECTION_NAME).doc(sid).delete();
    } catch (e) {
        console.error('[jinro] セッション削除エラー:', e);
    }
}

/**
 * ユーザーがGM権限（メインGMまたは共同GM）を持っているか判定
 */
function isGmUser(session, userId) {
    if (!session) return false;
    if (session.gmId === userId) return true;
    if (session.subGmIds && session.subGmIds.has(userId)) return true;
    return false;
}

// ─── 画面描画関数 ──────────────────────────────────────────────

function buildPanelEmbed(session) {
    const players = [...session.players];
    const subGmText = session.subGmIds && session.subGmIds.size > 0
        ? [...session.subGmIds].map(id => `<@${id}>`).join('、')
        : 'なし';

    const embed = new EmbedBuilder()
        .setTitle('🐺 防災人狼 ゲームマスターパネル（手動登録モード）')
        .setColor(session.distributed ? 0x2ECC71 : 0x8E44AD)
        .addFields(
            { name: 'ゲームマスター', value: `<@${session.gmId}>`, inline: true },
            { name: '共同ゲームマスター', value: subGmText, inline: true },
            {
                name: `選択中のプレイヤー (${players.length}人)`,
                value: players.length ? players.map(id => `<@${id}>`).join('\n') : '（下のプルダウンからプレイヤーを選択してください）',
                inline: false,
            },
            {
                name: '参加可能人数',
                value: `${MIN_PLAYERS}人 〜 ${MAX_PLAYERS}人`,
                inline: false,
            }
        )
        .setFooter({ text: '操作できるのはゲームマスター（メイン・共同）のみです' })
        .setTimestamp();

    if (session.distributed) {
        embed.addFields({ name: 'ステータス', value: '✅ 役職を手動登録し、DMで配布しました' });
    } else {
        embed.addFields({ name: 'ステータス', value: '⏳ プレイヤー選択・配役登録待ち' });
    }

    return embed;
}

function buildPanelComponents(sessionId, session) {
    const selectPlayersRow = new ActionRowBuilder().addComponents(
        new UserSelectMenuBuilder()
            .setCustomId(`jinro_select_${sessionId}`)
            .setPlaceholder('参加するプレイヤーを選択してください')
            .setMinValues(1)
            .setMaxValues(MAX_PLAYERS)
            .setDefaultUsers([...session.players])
    );

    const selectSubGmRow = new ActionRowBuilder().addComponents(
        new UserSelectMenuBuilder()
            .setCustomId(`jinro_subgm_select_${sessionId}`)
            .setPlaceholder('共同GMを選択してください（任意・複数可）')
            .setMinValues(0)
            .setMaxValues(5)
            .setDefaultUsers([...(session.subGmIds || [])])
    );

    const buttonRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`jinro_manual_setup_${sessionId}`)
            .setLabel('役職を手動で割り当てる')
            .setEmoji('📝')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`jinro_reset_${sessionId}`)
            .setLabel('選択をリセット')
            .setEmoji('🔄')
            .setStyle(ButtonStyle.Secondary)
    );

    return [selectPlayersRow, selectSubGmRow, buttonRow];
}

async function handleJinroCommand(interaction, db, jinroSessions) {
    if (interaction.commandName !== 'game-jinro') return false;

    if (!interaction.guild) {
        await interaction.reply({ content: '❌ このコマンドはサーバー内で実行してください。', flags: MessageFlags.Ephemeral });
        return true;
    }

    const session = {
        gmId: interaction.user.id,
        subGmIds: new Set(),
        guildId: interaction.guild.id,
        players: new Set(),
        distributed: false,
        manualAssignments: new Map(),
        manualIndex: 0,
    };

    const tempId = `${interaction.id}`;
    const embed = buildPanelEmbed(session);
    const components = buildPanelComponents(tempId, session);

    const reply = await interaction.reply({
        embeds: [embed],
        components,
        flags: undefined,
        withResponse: true,
    }).catch(() => null);

    let message = reply?.resource?.message ?? null;
    if (!message) {
        try { message = await interaction.fetchReply(); } catch { /* 無視 */ }
    }
    if (!message) return true;

    await saveSession(db, message.id, session, jinroSessions);
    try {
        await interaction.editReply({
            embeds: [buildPanelEmbed(session)],
            components: buildPanelComponents(message.id, session),
        });
    } catch (e) {
        if (e.code !== 10008) {
            console.error('[game-jinro] パネル更新エラー:', e);
        }
    }

    return true;
}

async function handleJinroUserSelect(interaction, jinroSessions, db) {
    const isPlayerSelect = interaction.customId.startsWith('jinro_select_');
    const isSubGmSelect = interaction.customId.startsWith('jinro_subgm_select_');

    if (!isPlayerSelect && !isSubGmSelect) return false;

    if (!interaction.deferred && !interaction.replied) {
        await interaction.deferUpdate().catch(() => {});
    }

    const sid = interaction.message.id;
    const session = await getSession(db, sid, jinroSessions);
    if (!session) {
        await interaction.followUp({ content: '❌ このパネルは無効になっています。もう一度 /game-jinro を実行してください。', flags: MessageFlags.Ephemeral }).catch(() => {});
        return true;
    }

    if (!isGmUser(session, interaction.user.id)) {
        await interaction.followUp({ content: '❌ このパネルはゲームマスター（メイン・共同）のみ操作できます。', flags: MessageFlags.Ephemeral }).catch(() => {});
        return true;
    }

    if (isPlayerSelect) {
        session.players = new Set(interaction.values);
        session.distributed = false;
        session.manualAssignments.clear();
        session.manualIndex = 0;
    } else if (isSubGmSelect) {
        session.subGmIds = new Set(interaction.values);
    }

    await saveSession(db, sid, session, jinroSessions);
    try {
        await interaction.editReply({
            embeds: [buildPanelEmbed(session)],
            components: buildPanelComponents(sid, session),
        });
    } catch (e) {
        if (e.code !== 10008) {
            console.error('[game-jinro] パネル更新エラー:', e);
        }
    }
    return true;
}

async function sendRoleDm(interaction, userId, roleKey, assignments, sid) {
    const info = ROLE_INFO[roleKey];
    const embed = new EmbedBuilder()
        .setTitle(`${info.emoji} あなたの役職: ${info.name}`)
        .setColor(0x8E44AD)
        .addFields(
            { name: '陣営', value: info.team, inline: true },
            { name: '能力・ルール', value: info.description, inline: false },
            { name: '勝利条件', value: WIN_CONDITIONS, inline: false }
        )
        .setFooter({ text: '他のプレイヤーには役職を教えないようにしましょう' })
        .setTimestamp();

    if (roleKey === 'werewolf') {
        const partnerIds = [];
        for (const [id, rKey] of assignments) {
            if (rKey === 'werewolf' && id !== userId) {
                partnerIds.push(id);
            }
        }
        if (partnerIds.length > 0) {
            const partners = partnerIds.map(id => `<@${id}>`).join('、');
            embed.addFields({ name: '🐺 仲間の人狼', value: partners, inline: false });
        } else {
            embed.addFields({ name: '🐺 仲間の人狼', value: 'なし（あなた1人です）', inline: false });
        }

        const chatUrl = `https://your-site.com/chat?room=${sid}`;
        embed.addFields({
            name: '💬 人狼専用チャットルーム',
            value: `他の人狼と話し合うための専用チャットはこちらです:\n${chatUrl}`,
            inline: false,
        });
    }

    const user = await interaction.client.users.fetch(userId);
    await user.send({ embeds: [embed] });
}

// ─── 進行パネル ────────────────────────────────────────────────

function buildProgressPanelEmbed(session) {
    const aliveList = [...session.alive].map(id => `<@${id}>`).join('\n') || 'なし';
    const embed = new EmbedBuilder()
        .setTitle('🎮 防災人狼 進行パネル')
        .setColor(0x3498DB)
        .setDescription(
            'このパネルのボタンでゲームを進行できます。\n' +
            '🌙 夜の行動を開始 → 役職を持つプレイヤーへ行動選択をDM送信\n' +
            '📋 夜を集計 → 全員の行動を集計し、結果をここに送ります\n' +
            '🗳️ 投票を開始 → 生存者全員へリアクション投票をDM送信\n' +
            '📊 投票を集計 → 投票結果をここに送ります\n' +
            '⚖️ 処刑を確定 → 処刑するプレイヤーを選び、霊媒結果を自動送信します\n' +
            '🎭 役職一覧 → 誰が何の役職か（ゲームマスターだけに表示）をいつでも再確認できます'
        )
        .addFields(
            { name: `現在の生存者 (${session.alive.size}人)`, value: aliveList },
            { name: '現在のラウンド', value: `${session.round}日目`, inline: true }
        )
        .setTimestamp();

    if (session.assignments && session.assignments.size) {
        embed.addFields({ name: '🎭 役職一覧（あなただけに表示）', value: buildRoleListText(session) });
    }

    return embed;
}

function buildRoleListText(session) {
    const lines = [];
    for (const [playerId, roleKey] of session.assignments) {
        const info = ROLE_INFO[roleKey];
        const status = session.alive.has(playerId) ? '🟢生存' : '💀脱落';
        lines.push(`${status} <@${playerId}> → ${info.emoji} ${info.name}（${info.team}）`);
    }
    return lines.join('\n') || 'なし';
}

function buildProgressPanelComponents(sid) {
    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`jinro_night_start_${sid}`).setLabel('夜の行動を開始').setEmoji('🌙').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`jinro_night_tally_${sid}`).setLabel('夜を集計').setEmoji('📋').setStyle(ButtonStyle.Secondary)
    );
    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`jinro_vote_start_${sid}`).setLabel('投票を開始').setEmoji('🗳️').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`jinro_vote_tally_${sid}`).setLabel('投票を集計').setEmoji('📊').setStyle(ButtonStyle.Secondary)
    );
    const row3 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`jinro_execute_open_${sid}`).setLabel('処刑を確定').setEmoji('⚖️').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`jinro_alive_${sid}`).setLabel('生存者一覧').setEmoji('👥').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`jinro_roles_${sid}`).setLabel('役職一覧').setEmoji('🎭').setStyle(ButtonStyle.Secondary)
    );
    const row4 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`jinro_script_${sid}`).setLabel('進行台本を見る').setEmoji('📜').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`jinro_end_${sid}`).setLabel('ゲーム終了').setEmoji('🏁').setStyle(ButtonStyle.Danger)
    );
    return [row1, row2, row3, row4];
}

function buildRoleBreakdownText(session) {
    const counts = {};
    for (const roleKey of session.assignments.values()) {
        counts[roleKey] = (counts[roleKey] ?? 0) + 1;
    }
    return Object.entries(counts)
        .map(([roleKey, c]) => `${ROLE_INFO[roleKey].emoji} ${ROLE_INFO[roleKey].name} ×${c}`)
        .join(' / ');
}

function buildScriptEmbeds(session) {
    const playerCount = session.assignments.size;

    const openingEmbed = new EmbedBuilder()
        .setTitle('📜 防災人狼 進行台本 ①冒頭説明')
        .setColor(0x9B59B6)
        .setDescription(
            'ゲームマスターはこの台本を読み上げながら、進行パネルのボタンを押して進めてください。\n' +
            '（行動指示や結果発表はBotが各プレイヤーのDMで個別に行います）'
        )
        .addFields(
            { name: '参加人数', value: String(playerCount) + '人', inline: true },
            { name: '役職内訳（人数のみ）', value: buildRoleBreakdownText(session) || 'なし', inline: false },
            { name: '勝利条件', value: WIN_CONDITIONS, inline: false },
            {
                name: '🗣️ 冒頭セリフ例',
                value:
                    '「これから防災人狼を始めます。\n' +
                    '参加者は ' + playerCount + ' 名です。各自、このあとBotからDMが届くので必ず確認してください。」\n' +
                    '「人狼陣営は人狼と村人の数が同じになれば勝利、市民陣営は人狼を全滅させれば勝利、' +
                    '第三陣営（ツイッタラー）は生存者の過半数を騙せば勝利です。」\n' +
                    '「では1日目の夜に入ります。」',
            }
        );

    const flowEmbed = new EmbedBuilder()
        .setTitle('📜 防災人狼 進行台本 ②1日の流れ・セリフ例')
        .setColor(0x9B59B6)
        .addFields(
            {
                name: '🌙 夜の時間（ナビゲーション）',
                value: '「これより夜の行動です...」',
            }
        );

    return [openingEmbed, flowEmbed];
}

async function getDisplayName(client, guildId, userId) {
    try {
        const guild = await client.guilds.fetch(guildId);
        const member = await guild.members.fetch(userId);
        return member.displayName;
    } catch {
        try {
            const user = await client.users.fetch(userId);
            return user.username;
        } catch {
            return userId;
        }
    }
}

async function buildPlayerOptions(client, session, excludeIds = []) {
    const excludeSet = new Set(excludeIds);
    const targets = [...session.alive].filter(id => !excludeSet.has(id));
    const options = [];
    for (const id of targets) {
        const label = await getDisplayName(client, session.guildId, id);
        options.push({ label: label.slice(0, 100), value: id });
    }
    return options;
}

function checkPhase(session, expected) {
    if (!session.distributed) return '❌ まだ役職を配布していません。';
    if (session.phase !== expected) {
        return `❌ 今はその操作を行えません（現在のフェーズ: ${session.phase}）。`;
    }
    return null;
}

async function startNightPhase(interaction, session, sid, jinroSessions, db) {
    session.nightActions = new Map();
    session.nightLog = [];

    const sent = [];
    const failed = [];

    for (const playerId of session.alive) {
        const roleKey = session.assignments.get(playerId);

        // ツイッタラーは2日目以降のみ行動可能
        if (roleKey === 'twitterer' && session.round === 1) continue;

        if (!NIGHT_ACTION_ROLES.includes(roleKey)) continue;

        const excludeIds = roleKey === 'minister' ? [] : [playerId];
        const options = await buildPlayerOptions(interaction.client, session, excludeIds);
        if (options.length === 0) continue;

        const select = new StringSelectMenuBuilder()
            .setCustomId(`jinro_nightsel_${sid}_${roleKey}`)
            .setPlaceholder('対象プレイヤーを選択')
            .addOptions(options.slice(0, 25));

        const embed = new EmbedBuilder()
            .setTitle(`${ROLE_INFO[roleKey].emoji} 夜の行動 (${session.round}日目の夜)`)
            .setColor(0x2C3E50)
            .setDescription(NIGHT_ACTION_PROMPT[roleKey]);

        try {
            const user = await interaction.client.users.fetch(playerId);
            await user.send({ embeds: [embed], components: [new ActionRowBuilder().addComponents(select)] });
            sent.push(playerId);
        } catch {
            failed.push(playerId);
        }
    }

    session.phase = 'night';
    await saveSession(db, sid, session, jinroSessions);

    const embed = new EmbedBuilder()
        .setTitle('🌙 夜の行動を開始しました')
        .setColor(0x2C3E50)
        .addFields({ name: '行動DM送信済み', value: sent.length ? sent.map(id => `<@${id}>`).join('\n') : 'なし' });
    if (failed.length) {
        embed.addFields({ name: '⚠️ DM送信失敗（本人にDM開放を依頼してください）', value: failed.map(id => `<@${id}>`).join('\n') });
    }
    await interaction.editReply({ embeds: [embed] });
}

async function tallyNightPhase(interaction, session, sid, jinroSessions, db) {
    let werewolfTarget = null;
    let ministerTarget = null;
    let twittererId = null;
    let twittererTarget = null;
    const werewolfVotes = {};

    for (const [actorId, action] of session.nightActions) {
        if (action.role === 'werewolf') {
            werewolfVotes[action.targetId] = (werewolfVotes[action.targetId] ?? 0) + 1;
        } else if (action.role === 'minister') {
            ministerTarget = action.targetId;
        } else if (action.role === 'twitterer' && session.round > 1) {
            twittererId = actorId;
            twittererTarget = action.targetId;
        }
    }

    const werewolfEntries = Object.entries(werewolfVotes);
    if (werewolfEntries.length) {
        werewolfEntries.sort((a, b) => b[1] - a[1]);
        werewolfTarget = werewolfEntries[0][0];
    }

    const deaths = [];
    let protectedFlag = false;

    if (werewolfTarget) {
        if (werewolfTarget === ministerTarget) {
            protectedFlag = true;
        } else {
            session.alive.delete(werewolfTarget);
            deaths.push({ id: werewolfTarget, cause: '🐺 人狼に襲撃された' });
        }
    }

    let twittererSelfDeath = false;
    let deceivedPlayerId = null;

    if (twittererId && twittererTarget) {
        if (twittererTarget === ministerTarget) {
            session.alive.delete(twittererId);
            deaths.push({ id: twittererId, cause: '🐦 避難所の人を騙そうとして自滅した' });
            twittererSelfDeath = true;
        } else {
            deceivedPlayerId = twittererTarget;

            const fakeNewsTemplates = [
                '📢 【噂】あなたの元に「本日、村の中に人狼が2人潜伏している」という匿名のメッセージが届きました...',
                '📢 【情報】「防災大臣の避難所は機能していない」という噂がSNSで拡散されています...',
                '📢 【警告】「昨晩の襲撃は失敗に終わった」という裏情報が入りました...',
            ];
            const fakeNews = fakeNewsTemplates[Math.floor(Math.random() * fakeNewsTemplates.length)];

            try {
                const deceivedUser = await interaction.client.users.fetch(deceivedPlayerId);
                const fakeEmbed = new EmbedBuilder()
                    .setTitle('📲 匿名情報（SNS）')
                    .setColor(0xE67E22)
                    .setDescription(fakeNews)
                    .setFooter({ text: '※この情報が真実か偽情報かは分かりません' });
                await deceivedUser.send({ embeds: [fakeEmbed] });
            } catch { /* 無視 */ }
        }
    }

    for (const d of deaths) {
        try {
            const user = await interaction.client.users.fetch(d.id);
            await user.send(`💀 あなたは脱落しました。（理由: ${d.cause}）`);
        } catch { /* 無視 */ }
    }

    session.phase = 'day';
    await saveSession(db, sid, session, jinroSessions);

    const embed = new EmbedBuilder()
        .setTitle(`📋 夜の集計結果 (${session.round}日目の朝)`)
        .setColor(0xE67E22)
        .addFields(
            { name: '🏛️ 避難所に避難した人', value: ministerTarget ? `<@${ministerTarget}> （※本日は議論での発言不可・投票のみ可能）` : 'なし' },
            { name: '💀 犠牲者（死亡者）', value: deaths.length ? deaths.map(d => `<@${d.id}>`).join('\n') : 'なし' }
        );

    if (deceivedPlayerId) {
        embed.addFields({ name: '📢 偽情報（ツイッタラー）報告', value: `<@${deceivedPlayerId}> さんが偽情報により騙されました！` });
    }

    if (session.nightLog.length) {
        embed.addFields({
            name: '🔮 占い結果ログ',
            value: session.nightLog.map(l => `<@${l.seerId}> が <@${l.targetId}> を占い → ${l.result}`).join('\n'),
        });
    }
    embed.addFields({ name: '👥 現在の生存者', value: [...session.alive].map(id => `<@${id}>`).join('\n') || 'なし' });

    await interaction.editReply({ embeds: [embed] });
}

async function startVotePhase(interaction, session, sid, jinroVoteMessages, jinroSessions, db) {
    session.votes = new Map();
    session.voteOrder = [...session.alive];

    const listLines = session.voteOrder.map((id, i) => `${VOTE_EMOJIS[i]} <@${id}>`);
    listLines.push(`${SKIP_EMOJI} スキップ（誰も処刑しない）`);
    const listText = listLines.join('\n');

    const sent = [];
    const failed = [];

    for (const voterId of session.alive) {
        try {
            const user = await interaction.client.users.fetch(voterId);
            const embed = new EmbedBuilder()
                .setTitle(`🗳️ 投票タイム (${session.round}日目)`)
                .setColor(0xC0392B)
                .setDescription('処刑したいプレイヤー、またはスキップに対応するリアクションを押してください。\n\n' + listText);
            
            const msg = await user.send({ embeds: [embed] });

            for (let i = 0; i < session.voteOrder.length; i++) {
                await msg.react(VOTE_EMOJIS[i]).catch(() => {});
            }
            await msg.react(SKIP_EMOJI).catch(() => {});

            jinroVoteMessages.set(msg.id, { sid, voterId });
            sent.push(voterId);
        } catch {
            failed.push(voterId);
        }
    }

    session.phase = 'vote';
    await saveSession(db, sid, session, jinroSessions);

    const embed = new EmbedBuilder()
        .setTitle('🗳️ 投票を開始しました')
        .setColor(0xC0392B)
        .addFields({ name: '投票DM送信済み', value: sent.length ? sent.map(id => `<@${id}>`).join('\n') : 'なし' });
    if (failed.length) {
        embed.addFields({ name: '⚠️ DM送信失敗（本人にDM開放を依頼してください）', value: failed.map(id => `<@${id}>`).join('\n') });
    }
    await interaction.editReply({ embeds: [embed] });
}

async function tallyVotePhase(interaction, session, sid, jinroSessions, db) {
    const counts = {};
    for (const targetId of session.votes.values()) {
        counts[targetId] = (counts[targetId] ?? 0) + 1;
    }
    const ranking = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    const nonVoters = [...session.alive].filter(id => !session.votes.has(id));

    session.phase = 'vote_done';
    await saveSession(db, sid, session, jinroSessions);

    const tallyLines = ranking.map(([id, c]) => {
        if (id === SKIP_VALUE) {
            return `🚫 スキップ（処刑なし）: ${c}票`;
        }
        return `<@${id}>: ${c}票`;
    });

    const embed = new EmbedBuilder()
        .setTitle(`📊 投票集計結果 (${session.round}日目)`)
        .setColor(0xC0392B)
        .addFields(
            {
                name: '得票数',
                value: tallyLines.length
                    ? tallyLines.join('\n')
                    : '投票がありませんでした',
            },
            { name: '未投票', value: nonVoters.length ? nonVoters.map(id => `<@${id}>`).join('\n') : 'なし' }
        )
        .setFooter({ text: '「処刑を確定」ボタンで処刑対象（またはスキップ）を選択してください' });

    await interaction.editReply({ embeds: [embed] });
}

async function executePlayer(interaction, session, targetId, sid, jinroSessions, db) {
    if (targetId === SKIP_VALUE) {
        session.votes = new Map();
        session.phase = 'standby';
        session.round += 1;
        await saveSession(db, sid, session, jinroSessions);

        const embed = new EmbedBuilder()
            .setTitle('⚖️ 処刑結果: スキップ')
            .setColor(0x7F8C8D)
            .setDescription('本日分の処刑は行われませんでした（誰も脱落しません）。')
            .addFields(
                { name: '現在の生存者', value: [...session.alive].map(id => `<@${id}>`).join('\n') || 'なし' }
            );

        await interaction.editReply({ embeds: [embed] });
        return;
    }

    session.alive.delete(targetId);
    const roleKey = session.assignments.get(targetId);
    const info = ROLE_INFO[roleKey];

    try {
        const user = await interaction.client.users.fetch(targetId);
        await user.send('⚖️ あなたは村の投票により処刑され、脱落しました。');
    } catch { /* 無視 */ }

    const mediumResult = mediumJudge(roleKey);
    for (const playerId of session.alive) {
        if (session.assignments.get(playerId) !== 'medium') continue;
        try {
            const user = await interaction.client.users.fetch(playerId);
            await user.send(`🕯️ 霊媒結果: 処刑されたプレイヤーは ${mediumResult} です。`);
        } catch { /* 無視 */ }
    }

    session.votes = new Map();
    session.phase = 'standby';
    session.round += 1;
    await saveSession(db, sid, session, jinroSessions);

    const embed = new EmbedBuilder()
        .setTitle('⚖️ 処刑を確定しました')
        .setColor(0x7F8C8D)
        .addFields(
            { name: '処刑されたプレイヤー', value: `<@${targetId}>` },
            { name: '役職', value: `${info.emoji} ${info.name}（${info.team}）` },
            { name: '現在の生存者', value: [...session.alive].map(id => `<@${id}>`).join('\n') || 'なし' }
        )
        .setFooter({ text: '霊媒師には個別に結果をDM送信しました。' });

    await interaction.editReply({ embeds: [embed] });
}

// ─── 手動配役 ─────────────────────────

function buildManualSetupPayload(session, sid) {
    const playerIds = [...session.players];
    const index = session.manualIndex;
    const targetUserId = playerIds[index];
    const currentRole = session.manualAssignments.get(targetUserId) || 'citizen';

    const listSummary = playerIds.map((id, i) => {
        const rKey = session.manualAssignments.get(id) || 'citizen';
        const rInfo = ROLE_INFO[rKey];
        const pointer = i === index ? '👉 **' : '';
        const endPointer = i === index ? '**' : '';
        return `${pointer}${i + 1}. <@${id}> : ${rInfo.emoji} ${rInfo.name}${endPointer}`;
    }).join('\n');

    const embed = new EmbedBuilder()
        .setTitle(`📝 手動配役の登録 (${index + 1}人目 / 全 ${playerIds.length}人)`)
        .setColor(0x3498DB)
        .setDescription(`現在設定中のプレイヤー: <@${targetUserId}>\n下のメニューから役職を選択してください。`)
        .addFields({ name: '📋 全員の登録状況', value: listSummary });

    const select = new StringSelectMenuBuilder()
        .setCustomId(`jinro_setrole_${sid}`)
        .setPlaceholder('役職を選択してください')
        .addOptions(
            Object.entries(ROLE_INFO).map(([rKey, info]) => ({
                label: `${info.emoji} ${info.name}`,
                value: rKey,
                default: rKey === currentRole,
            }))
        );

    const navRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`jinro_prev_${sid}`)
            .setLabel('前の人')
            .setEmoji('◀️')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(index === 0),
        new ButtonBuilder()
            .setCustomId(`jinro_next_${sid}`)
            .setLabel('次の人')
            .setEmoji('▶️')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(index === playerIds.length - 1)
    );

    const confirmRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`jinro_confirm_assign_${sid}`)
            .setLabel('この配役で確定してDM配布')
            .setEmoji('✅')
            .setStyle(ButtonStyle.Success)
    );

    return {
        embeds: [embed],
        components: [
            new ActionRowBuilder().addComponents(select),
            navRow,
            confirmRow,
        ],
    };
}

async function handleManualSetupStartEphemeral(interaction, session, sid, jinroSessions, db) {
    const playerIds = [...session.players];
    const pool = buildRolePool(playerIds.length);
    if (!pool) {
        await interaction.followUp({ content: `❌ 参加人数は ${MIN_PLAYERS}人〜${MAX_PLAYERS}人 の範囲で選択してください（現在: ${playerIds.length}人）。`, flags: MessageFlags.Ephemeral }).catch(() => {});
        return true;
    }

    if (session.manualAssignments.size === 0) {
        playerIds.forEach((id, i) => {
            session.manualAssignments.set(id, pool[i]);
        });
    }
    session.manualIndex = 0;
    await saveSession(db, sid, session, jinroSessions);

    const payload = buildManualSetupPayload(session, sid);
    await interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral }).catch(() => {});
    return true;
}

async function handleConfirmAssign(interaction, session, sid, jinroSessions, db) {
    session.assignments = new Map(session.manualAssignments);
    session.alive = new Set(session.players);
    session.distributed = true;
    session.phase = 'standby';
    session.round = 1;
    await saveSession(db, sid, session, jinroSessions);

    for (const [userId, roleKey] of session.assignments) {
        try {
            await sendRoleDm(interaction, userId, roleKey, session.assignments, sid);
        } catch (e) {
            console.error(`[jinro] DM送信失敗: ${userId}`, e);
        }
    }

    const progressEmbed = buildProgressPanelEmbed(session);
    const progressComponents = buildProgressPanelComponents(sid);

    await interaction.followUp({
        content: '✅ 役職を確定し、全員にDMで配布しました！ゲーム進行パネルを出力します。',
        embeds: [progressEmbed],
        components: progressComponents,
    }).catch(() => {});

    return true;
}

/**
 * GM用ボタン処理
 */
async function handleJinroButton(interaction, jinroSessions, db, jinroVoteMessages) {
    const customId = interaction.customId;
    if (!customId.startsWith('jinro_')) return false;

    const prefixes = [
        'jinro_manual_setup_', 'jinro_confirm_assign_', 'jinro_reset_',
        'jinro_prev_', 'jinro_next_',
        'jinro_night_start_', 'jinro_night_tally_',
        'jinro_vote_start_', 'jinro_vote_tally_',
        'jinro_execute_open_', 'jinro_alive_', 'jinro_roles_', 'jinro_script_', 'jinro_end_',
    ];
    const prefix = prefixes.find(p => customId.startsWith(p));
    if (!prefix) return false;
    const sid = customId.slice(prefix.length);

    if (!interaction.deferred && !interaction.replied) {
        await interaction.deferUpdate().catch(() => {});
    }

    const session = await getSession(db, sid, jinroSessions);
    if (!session) {
        await interaction.followUp({ content: '❌ このパネルは無効になっています。もう一度 /game-jinro を実行してください。', flags: MessageFlags.Ephemeral }).catch(() => {});
        return true;
    }

    if (!isGmUser(session, interaction.user.id)) {
        await interaction.followUp({ content: '❌ このパネルはゲームマスター（メイン・共同）のみ操作できます。', flags: MessageFlags.Ephemeral }).catch(() => {});
        return true;
    }

    if (prefix === 'jinro_reset_') {
        session.players = new Set();
        session.distributed = false;
        session.manualAssignments.clear();
        session.manualIndex = 0;
        await saveSession(db, sid, session, jinroSessions);
        try {
            await interaction.editReply({
                embeds: [buildPanelEmbed(session)],
                components: buildPanelComponents(sid, session),
            });
        } catch (e) {
            if (e.code !== 10008) console.error('[jinro] パネル更新エラー:', e);
        }
        return true;
    }

    if (prefix === 'jinro_manual_setup_') {
        if (session.players.size < MIN_PLAYERS || session.players.size > MAX_PLAYERS) {
            await interaction.followUp({ content: `❌ 参加人数は ${MIN_PLAYERS}人〜${MAX_PLAYERS}人 で選んでください。`, flags: MessageFlags.Ephemeral }).catch(() => {});
            return true;
        }
        return await handleManualSetupStartEphemeral(interaction, session, sid, jinroSessions, db);
    }

    if (prefix === 'jinro_prev_') {
        if (session.manualIndex > 0) session.manualIndex--;
        await saveSession(db, sid, session, jinroSessions);
        const payload = buildManualSetupPayload(session, sid);
        try {
            await interaction.editReply(payload);
        } catch (e) {
            if (e.code !== 10008) console.error('[jinro] パネル更新エラー:', e);
        }
        return true;
    }

    if (prefix === 'jinro_next_') {
        const playerIds = [...session.players];
        if (session.manualIndex < playerIds.length - 1) session.manualIndex++;
        await saveSession(db, sid, session, jinroSessions);
        const payload = buildManualSetupPayload(session, sid);
        try {
            await interaction.editReply(payload);
        } catch (e) {
            if (e.code !== 10008) console.error('[jinro] パネル更新エラー:', e);
        }
        return true;
    }

    if (prefix === 'jinro_confirm_assign_') {
        return await handleConfirmAssign(interaction, session, sid, jinroSessions, db);
    }

    if (prefix === 'jinro_night_start_') {
        const err = checkPhase(session, 'standby');
        if (err) { await interaction.followUp({ content: err, flags: MessageFlags.Ephemeral }).catch(() => {}); return true; }
        await startNightPhase(interaction, session, sid, jinroSessions, db);
        return true;
    }

    if (prefix === 'jinro_night_tally_') {
        const err = checkPhase(session, 'night');
        if (err) { await interaction.followUp({ content: err, flags: MessageFlags.Ephemeral }).catch(() => {}); return true; }
        await tallyNightPhase(interaction, session, sid, jinroSessions, db);
        return true;
    }

    if (prefix === 'jinro_vote_start_') {
        const err = checkPhase(session, 'day');
        if (err) { await interaction.followUp({ content: err, flags: MessageFlags.Ephemeral }).catch(() => {}); return true; }
        await startVotePhase(interaction, session, sid, jinroVoteMessages, jinroSessions, db);
        return true;
    }

    if (prefix === 'jinro_vote_tally_') {
        const err = checkPhase(session, 'vote');
        if (err) { await interaction.followUp({ content: err, flags: MessageFlags.Ephemeral }).catch(() => {}); return true; }
        await tallyVotePhase(interaction, session, sid, jinroSessions, db);
        return true;
    }

    if (prefix === 'jinro_execute_open_') {
        if (!session.distributed) {
            await interaction.followUp({ content: '❌ まだ役職を配布していません。', flags: MessageFlags.Ephemeral }).catch(() => {});
            return true;
        }
        const options = await buildPlayerOptions(interaction.client, session);
        options.unshift({ label: '🚫 誰も処刑しない（スキップ）', value: SKIP_VALUE });

        const select = new StringSelectMenuBuilder()
            .setCustomId(`jinro_executesel_${sid}`)
            .setPlaceholder('処刑するプレイヤー（またはスキップ）を選択')
            .addOptions(options.slice(0, 25));

        await interaction.followUp({
            content: '秤 処刑するプレイヤーを選択してください。',
            components: [new ActionRowBuilder().addComponents(select)],
            flags: MessageFlags.Ephemeral,
        }).catch(() => {});
        return true;
    }

    if (prefix === 'jinro_alive_') {
        const aliveText = [...session.alive].map(id => `<@${id}>`).join('\n') || 'なし';
        await interaction.followUp({
            content: `👥 **現在の生存者一覧 (${session.alive.size}人)**\n${aliveText}`,
            flags: MessageFlags.Ephemeral,
        }).catch(() => {});
        return true;
    }

    if (prefix === 'jinro_roles_') {
        const rolesText = buildRoleListText(session);
        await interaction.followUp({
            content: `🎭 **役職一覧（あなただけに表示）**\n${rolesText}`,
            flags: MessageFlags.Ephemeral,
        }).catch(() => {});
        return true;
    }

    if (prefix === 'jinro_script_') {
        const embeds = buildScriptEmbeds(session);
        await interaction.followUp({
            embeds,
            flags: MessageFlags.Ephemeral,
        }).catch(() => {});
        return true;
    }

    if (prefix === 'jinro_end_') {
        await deleteSession(db, sid, jinroSessions);
        await interaction.followUp({
            content: '🏁 ゲームを終了し、セッションを削除しました。お疲れ様でした！',
        }).catch(() => {});
        return true;
    }

    return true;
}

/**
 * セレクトメニュー処理
 */
async function handleJinroSelectMenu(interaction, jinroSessions, db) {
    const customId = interaction.customId;

    if (customId.startsWith('jinro_setrole_')) {
        if (!interaction.deferred && !interaction.replied) {
            await interaction.deferUpdate().catch(() => {});
        }
        const sid = customId.replace('jinro_setrole_', '');
        const session = await getSession(db, sid, jinroSessions);
        if (!session || !isGmUser(session, interaction.user.id)) return true;

        const playerIds = [...session.players];
        const targetUserId = playerIds[session.manualIndex];
        const selectedRole = interaction.values[0];

        session.manualAssignments.set(targetUserId, selectedRole);
        await saveSession(db, sid, session, jinroSessions);

        const payload = buildManualSetupPayload(session, sid);
        await interaction.editReply(payload).catch(() => {});
        return true;
    }

    if (customId.startsWith('jinro_nightsel_')) {
        if (!interaction.deferred && !interaction.replied) {
            await interaction.deferUpdate().catch(() => {});
        }
        const parts = customId.split('_');
        const sid = parts[2];
        const roleKey = parts[3];

        const session = await getSession(db, sid, jinroSessions);
        if (!session) return true;

        const targetId = interaction.values[0];
        session.nightActions.set(interaction.user.id, { role: roleKey, targetId });

        if (roleKey === 'seer') {
            const targetRole = session.assignments.get(targetId);
            const judgeResult = seerJudge(targetRole);
            session.nightLog.push({ seerId: interaction.user.id, targetId, result: judgeResult });
            await interaction.followUp({
                content: `🔮 占いの結果: <@${targetId}> は **${judgeResult}** です。`,
                flags: MessageFlags.Ephemeral,
            }).catch(() => {});
        } else {
            await interaction.followUp({
                content: `✅ 夜の行動を受け付けました（対象: <@${targetId}>）。`,
                flags: MessageFlags.Ephemeral,
            }).catch(() => {});
        }

        await saveSession(db, sid, session, jinroSessions);
        return true;
    }

    if (customId.startsWith('jinro_executesel_')) {
        if (!interaction.deferred && !interaction.replied) {
            await interaction.deferUpdate().catch(() => {});
        }
        const sid = customId.replace('jinro_executesel_', '');
        const session = await getSession(db, sid, jinroSessions);
        if (!session || !isGmUser(session, interaction.user.id)) return true;

        const targetId = interaction.values[0];
        await executePlayer(interaction, session, targetId, sid, jinroSessions, db);
        return true;
    }

    return false;
}

/**
 * 投票リアクションハンドラ
 */
async function handleJinroReaction(reaction, user, jinroVoteMessages, jinroSessions, db) {
    if (user.bot) return;

    const msgData = jinroVoteMessages.get(reaction.message.id);
    if (!msgData) return;

    const { sid, voterId } = msgData;
    if (user.id !== voterId) return;

    const session = await getSession(db, sid, jinroSessions);
    if (!session || session.phase !== 'vote') return;

    let targetId = null;
    let targetName = '';

    if (reaction.emoji.name === SKIP_EMOJI) {
        targetId = SKIP_VALUE;
        targetName = 'スキップ（誰も処刑しない）';
    } else {
        const emojiIndex = VOTE_EMOJIS.indexOf(reaction.emoji.name);
        if (emojiIndex === -1 || emojiIndex >= session.voteOrder.length) return;
        targetId = session.voteOrder[emojiIndex];
        targetName = `<@${targetId}>`;
    }

    session.votes.set(voterId, targetId);
    await saveSession(db, sid, session, jinroSessions);

    try {
        await user.send(`🗳️ ${targetName} への投票を受け付けました。`);
    } catch { /* 無視 */ }
}

/**
 * DMメッセージリレーハンドラ
 */
async function handleJinroDmRelay(message, jinroSessions, db) {
    if (message.author.bot || message.guild) return false;
    return false;
}

module.exports = {
    handleJinroCommand,
    handleJinroUserSelect,
    handleJinroButton,
    handleJinroSelectMenu,
    handleJinroStringSelect: handleJinroSelectMenu,
    handleJinroReaction,
    handleJinroVoteReaction: handleJinroReaction,
    handleJinroDmRelay,
    getSession,
    saveSession,
    deleteSession,
};
