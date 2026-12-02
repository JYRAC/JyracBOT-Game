'use strict';

const {
    ActionRowBuilder,
    EmbedBuilder,
    MessageFlags,
    ModalBuilder,
    OverwriteType,
    PermissionFlagsBits,
    TextInputBuilder,
    TextInputStyle,
} = require('discord.js');
const { sendCommandLog, sendLog } = require('../utils/permissions');
const {
    getMissingGuildPerms,
    getSession,
    listEntries,
    registerHead,
    unregisterHeads,
    readState,
    buildPanelPayload,
    refreshPanel,
} = require('../utils/vcAuto');

const RENAME_COOLDOWN_MS = 5 * 60 * 1000; // Discordの「チャンネル名変更は10分に2回まで」対策
const lastRename = new Map(); // vcId → timestamp

// ─── /vc-auto ──────────────────────────────────────────────────

async function handleVcAutoCommand(interaction, db) {
    if (interaction.commandName !== 'vc-auto') return false;

    if (!interaction.guild) {
        await interaction.editReply('❌ このコマンドはサーバー内で実行してください。');
        return true;
    }

    const sub = interaction.options.getSubcommand();

    // ── set: 待機VCを登録 ──
    if (sub === 'set') {
        const missing = getMissingGuildPerms(interaction.guild);
        if (missing.length > 0) {
            await interaction.editReply(
                `❌ 権限がありません。\n以下のDiscord権限をBOTに付与してください。\n` +
                missing.map(n => `・**${n}**`).join('\n')
            );
            return true;
        }

        const channel = interaction.options.getChannel('channel', true);
        const result = await registerHead(db, channel);
        if (result === 'exists') {
            await interaction.editReply(`⚠️ ${channel} はすでに /vc-auto の管理対象です。`);
            return true;
        }

        await interaction.editReply(
            `✅ ${channel} を自動作成VCとして登録しました。\n` +
            `・誰かが参加すると、同名の新しいVCが作成され、参加者専用の設定チャンネル（\`${channel.name}-ユーザー名\`）にパネルが設置されます。\n` +
            `・通話から全員がいなくなると、チャット履歴が作成者DM・管理者DM・指定チャンネルに送信され、そのVCと設定チャンネルが削除されます。\n` +
            `⚠️ 最初に使われた ${channel} 自体も削除され、代わりに同名の新しいVCが待機用として作られます。`
        );
        sendCommandLog(interaction, 'vc-auto set', db);
        return true;
    }

    // ── off: 登録解除 ──
    if (sub === 'off') {
        const channel = interaction.options.getChannel('channel');
        const count = await unregisterHeads(db, interaction.guild.id, channel?.id);
        if (count === 0) {
            await interaction.editReply(channel
                ? `⚠️ ${channel} は待機VCとして登録されていません。`
                : '⚠️ 解除できる待機VCがありません。');
            return true;
        }
        await interaction.editReply(
            `✅ 待機VCの登録を ${count} 件解除しました（VC自体は削除していません）。\n` +
            '通話中のVCは、これまで通り終了時に自動で後片付けされます。'
        );
        sendCommandLog(interaction, 'vc-auto off', db);
        return true;
    }

    // ── status: 現在の状況 ──
    if (sub === 'status') {
        const entries = listEntries(interaction.guild.id);
        const heads = entries.filter(e => e.kind === 'head' || e.kind === 'starting');
        const sessions = entries.filter(e => e.kind === 'session');

        const embed = new EmbedBuilder()
            .setTitle('🎙️ /vc-auto 状況')
            .addFields(
                {
                    name: `待機中のVC (${heads.length})`,
                    value: heads.length ? heads.slice(0, 20).map(e => `<#${e.vcId}>`).join('\n') : 'なし（/vc-auto set で登録してください）',
                },
                {
                    name: `使用中のVC (${sessions.length})`,
                    value: sessions.length
                        ? sessions.slice(0, 20).map(e => `<#${e.vcId}> ─ 作成者 <@${e.ownerId}>`).join('\n')
                        : 'なし',
                },
            )
            .setColor(0x3498DB);
        await interaction.editReply({ embeds: [embed] });
        return true;
    }

    return false;
}

// ─── パネル操作の共通チェック ──────────────────────────────────

async function resolvePanelTarget(interaction, vcId) {
    const respond = async (content) => {
        if (interaction.deferred || interaction.replied) {
            await interaction.editReply({ content }).catch(() => {});
        } else {
            await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
        }
    };

    const session = getSession(vcId);
    if (!session) {
        await respond('❌ このVCはすでに終了しています。');
        return null;
    }

    const isOwner = interaction.user.id === session.ownerId;
    const isManager = interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels) ?? false;
    if (!isOwner && !isManager) {
        await respond('❌ このパネルを操作できるのはVCの作成者のみです。');
        return null;
    }

    const vc = await interaction.guild.channels.fetch(vcId).catch(() => null);
    if (!vc) {
        await respond('❌ VCが見つかりませんでした。');
        return null;
    }

    return { session, vc };
}

/** 現在VCにいる人（作成者・Bot以外）に、ロック/非表示後も影響が出ないよう個別に許可を付ける */
async function allowCurrentMembers(vc, session, perms) {
    const targets = [...vc.members.values()].filter(m => !m.user.bot && m.id !== session.ownerId);
    await Promise.allSettled(
        targets.map(m => vc.permissionOverwrites.edit(m.id, perms, { type: OverwriteType.Member }))
    );
}

/**
 * ロール単位の権限（@everyone だけでなく、個別ロールに付与された許可も含む）を一括で切り替える
 * ※ ロール側に Allow が付いていると @everyone の Deny が上書きされるため、全ロールオーバーライトを対象にする
 */
async function setRolePermissions(vc, permKey, denyFlag) {
    const guildId = vc.guild.id;
    const roleOverwrites = [...vc.permissionOverwrites.cache.values()]
        .filter(ow => ow.type === OverwriteType.Role && ow.id !== guildId);

    // @everyone の設定（ロック/非表示なら false、解除なら null に戻す）
    await vc.permissionOverwrites.edit(guildId, { [permKey]: denyFlag ? false : null }, { type: OverwriteType.Role });

    // 他ロールのオーバーライトがある場合、許可(Allow)が付いていれば上書きする
    await Promise.allSettled(
        roleOverwrites.map(ow => {
            if (denyFlag) {
                // ロック/非表示時: 許可が付いているロールも拒否する
                if (ow.allow.has(permKey)) {
                    return vc.permissionOverwrites.edit(ow.id, { [permKey]: false }, { type: OverwriteType.Role });
                }
            } else {
                // 解除時: 拒否していたロールを元（許可）に戻す
                if (ow.deny.has(permKey)) {
                    return vc.permissionOverwrites.edit(ow.id, { [permKey]: true }, { type: OverwriteType.Role });
                }
            }
            return Promise.resolve();
        })
    );
}

// ─── ボタン ────────────────────────────────────────────────────

async function handleVcAutoButton(interaction, db) {
    if (!interaction.customId.startsWith('vca_')) return false;

    const [, action, vcId] = interaction.customId.split('_');
    if (!['lock', 'hide', 'limit', 'rename'].includes(action)) return false;

    const target = await resolvePanelTarget(interaction, vcId);
    if (!target) return true;
    const { session, vc } = target;

    if (action === 'limit') {
        const modal = new ModalBuilder()
            .setCustomId(`vca_modal_limit_${vcId}`)
            .setTitle('人数制限')
            .addComponents(new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('vca_limit_value')
                    .setLabel('人数 (0〜99 / 0で無制限)')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true)
                    .setMaxLength(2)
                    .setValue(String(vc.userLimit ?? 0))
            ));
        await interaction.showModal(modal);
        return true;
    }

    if (action === 'rename') {
        const modal = new ModalBuilder()
            .setCustomId(`vca_modal_rename_${vcId}`)
            .setTitle('VC名の変更')
            .addComponents(new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('vca_new_name')
                    .setLabel('新しいVC名')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true)
                    .setMaxLength(60)
                    .setValue(vc.name.slice(0, 60))
            ));
        await interaction.showModal(modal);
        return true;
    }

    await interaction.deferUpdate();
    const state = readState(vc);

    try {
        if (action === 'lock') {
            if (!state.locked) {
                await allowCurrentMembers(vc, session, { Connect: true });
                await setRolePermissions(vc, 'Connect', true);
            } else {
                await setRolePermissions(vc, 'Connect', false);
            }
            state.locked = !state.locked;
        } else {
            if (!state.hidden) {
                await allowCurrentMembers(vc, session, { ViewChannel: true, Connect: true });
                await setRolePermissions(vc, 'ViewChannel', true);
            } else {
                await setRolePermissions(vc, 'ViewChannel', false);
            }
            state.hidden = !state.hidden;
        }
        await interaction.editReply(buildPanelPayload(vc, session, state));

        sendLog(interaction.guild, new EmbedBuilder()
            .setTitle('🎙️ VC設定変更ログ')
            .addFields(
                { name: '使用者', value: `${interaction.user}`, inline: true },
                { name: '操作',   value: action === 'lock' ? (state.locked ? 'ロック' : 'ロック解除') : (state.hidden ? '非表示' : '表示'), inline: true },
                { name: 'VC',     value: `${vc}`, inline: true },
            )
            .setColor(0x3498DB)
            .setTimestamp(),
            db
        );
    } catch (e) {
        console.error('[vc-auto] 設定変更エラー:', e);
        await interaction.followUp({
            content: '❌ 設定の変更に失敗しました。Botの権限（チャンネルの管理・ロールの管理）を確認してください。',
            flags: MessageFlags.Ephemeral,
        }).catch(() => {});
    }
    return true;
}

// ─── モーダル ──────────────────────────────────────────────────

async function handleVcAutoModal(interaction, db) {
    if (!interaction.customId.startsWith('vca_modal_')) return false;

    const [, , kind, vcId] = interaction.customId.split('_');
    const target = await resolvePanelTarget(interaction, vcId);
    if (!target) return true;
    const { session, vc } = target;

    try {
        if (kind === 'limit') {
            const n = Number(interaction.fields.getTextInputValue('vca_limit_value').trim());
            if (!Number.isInteger(n) || n < 0 || n > 99) {
                await interaction.editReply('❌ 人数は 0〜99 の整数で入力してください。');
                return true;
            }
            await vc.edit({ userLimit: n, reason: `VC自動作成: ${interaction.user.username} が人数制限を変更` });
            await refreshPanel(interaction.guild, session, vc, { limit: n });
            await interaction.editReply(`✅ 人数制限を ${n === 0 ? '無制限' : `${n}人`} に設定しました。`);
            return true;
        }

        if (kind === 'rename') {
            const newName = interaction.fields.getTextInputValue('vca_new_name').trim();
            if (!newName) {
                await interaction.editReply('❌ 名前を入力してください。');
                return true;
            }
            const last = lastRename.get(vcId) ?? 0;
            const wait = RENAME_COOLDOWN_MS - (Date.now() - last);
            if (wait > 0) {
                await interaction.editReply(`⏳ 名前の変更は5分に1回までです。あと約 ${Math.ceil(wait / 60000)} 分お待ちください。`);
                return true;
            }
            lastRename.set(vcId, Date.now());

            await vc.setName(newName, `VC自動作成: ${interaction.user.username} が名前を変更`);
            const text = await interaction.guild.channels.fetch(session.textChannelId).catch(() => null);
            if (text) {
                const safeName = Array.from(`${newName}-${session.ownerUsername}`).slice(0, 95).join('');
                await text.setName(safeName, 'VC自動作成: VC名に合わせて変更').catch(() => {});
            }
            await refreshPanel(interaction.guild, session, vc, { name: newName });
            await interaction.editReply(`✅ VC名を **${newName}** に変更しました。`);
            return true;
        }
    } catch (e) {
        console.error('[vc-auto] モーダル処理エラー:', e);
        await interaction.editReply('❌ 設定の変更に失敗しました。Botの権限を確認してください。');
        return true;
    }

    return false;
}

// ─── ユーザー選択（許可 / 追放）───────────────────────────────

async function handleVcAutoUserSelect(interaction, db) {
    if (!interaction.customId.startsWith('vca_')) return false;

    const [, action, vcId] = interaction.customId.split('_');
    if (action !== 'permit' && action !== 'kick') return false;

    const target = await resolvePanelTarget(interaction, vcId);
    if (!target) return true;
    const { session, vc } = target;

    await interaction.deferUpdate();

    const done = [];
    const skipped = [];
    for (const userId of interaction.values) {
        if (userId === session.ownerId || userId === interaction.client.user.id) {
            skipped.push(`<@${userId}>`);
            continue;
        }
        try {
            if (action === 'permit') {
                await vc.permissionOverwrites.edit(userId, { ViewChannel: true, Connect: true }, { type: OverwriteType.Member });
            } else {
                // 追放時は接続・閲覧の両方を拒否し、通話中なら切断する
                await vc.permissionOverwrites.edit(userId, { ViewChannel: false, Connect: false }, { type: OverwriteType.Member });
                const member = vc.members.get(userId);
                if (member) await member.voice.disconnect('VC作成者による追放');
            }
            done.push(`<@${userId}>`);
        } catch (e) {
            console.error('[vc-auto] ユーザー選択エラー:', e);
            skipped.push(`<@${userId}>`);
        }
    }

    await interaction.editReply(buildPanelPayload(vc, session)).catch(() => {});

    const label = action === 'permit' ? '参加を許可しました' : '追放しました（再参加も禁止）';
    let content = done.length ? `✅ ${done.join(' ')} を${label}。` : '⚠️ 対象のユーザーはいませんでした。';
    if (skipped.length) content += `\n対象外/失敗: ${skipped.join(' ')}`;
    await interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => {});

    sendLog(interaction.guild, new EmbedBuilder()
        .setTitle('🎙️ VC設定変更ログ')
        .addFields(
            { name: '使用者', value: `${interaction.user}`, inline: true },
            { name: '操作',   value: action === 'permit' ? '参加許可' : '追放', inline: true },
            { name: 'VC',     value: `${vc}`, inline: true },
            { name: '対象',   value: done.join(' ') || 'なし', inline: false },
        )
        .setColor(0x3498DB)
        .setTimestamp(),
        db
    );
    return true;
}

module.exports = {
    handleVcAutoCommand,
    handleVcAutoButton,
    handleVcAutoModal,
    handleVcAutoUserSelect,
};
