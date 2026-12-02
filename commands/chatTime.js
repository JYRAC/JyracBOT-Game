'use strict';

const { EmbedBuilder, PermissionsBitField } = require('discord.js');
const { sendCommandLog, sendLog } = require('../utils/permissions');
const {
    parseTime, formatMinutes, isRestricted,
    setChatTimeRule, removeChatTimeRule, getChatTimeRule,
} = require('../utils/chatTime');

/**
 * /chat-time set | off | status
 * 指定した時間帯は、サーバー全体で管理権限を持たないユーザーの投稿を自動削除する
 * @returns {Promise<boolean>}
 */
async function handleChatTimeCommand(interaction, db) {
    if (interaction.commandName !== 'chat-time') return false;

    if (!interaction.guild) {
        await interaction.editReply('❌ このコマンドはサーバー内でのみ使用できます。');
        return true;
    }

    const sub = interaction.options.getSubcommand();
    const guildId = interaction.guild.id;

    try {
        // ── set ──────────────────────────────────────────────
        if (sub === 'set') {
            const s = parseTime(interaction.options.getString('start'));
            const e = parseTime(interaction.options.getString('end'));

            if (s === null || e === null) {
                await interaction.editReply('❌ 時刻は `HH:MM`（24時間表記・例: `22:00`）で指定してください。');
                return true;
            }
            if (s === e) {
                await interaction.editReply('❌ 開始時刻と終了時刻が同じです。別の時刻を指定してください。');
                return true;
            }
            if (!interaction.guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageMessages)) {
                await interaction.editReply(
                    '❌ 権限がありません。\nサーバー全体で機能させるため、BOTに以下のDiscord権限を付与してください。\n・**メッセージの管理**'
                );
                return true;
            }

            const start = formatMinutes(s);
            const end   = formatMinutes(e);
            await setChatTimeRule(db, guildId, start, end);

            await interaction.editReply(
                `✅ サーバー全体に投稿制限を設定しました。\n` +
                `🕒 **${start}〜${end}（JST）** は管理権限（管理者）を持つ人以外の投稿を、全チャンネルで自動削除します。\n` +
                (isRestricted({ start, end }) ? '⚠️ 現在はすでに制限時間帯です。' : '現在は制限時間外です。') +
                `\n※ BOTが閲覧・メッセージ管理できないチャンネルでは削除されません。`
            );

            sendLog(interaction.guild, new EmbedBuilder()
                .setTitle('🔒 投稿時間制限 設定ログ')
                .addFields(
                    { name: '設定者',   value: `${interaction.user}`,      inline: true },
                    { name: '対象',     value: 'サーバー全体',              inline: true },
                    { name: '制限時間', value: `${start}〜${end}（JST）`,  inline: false },
                )
                .setColor(0xE67E22)
                .setTimestamp(), db);

        // ── off ──────────────────────────────────────────────
        } else if (sub === 'off') {
            if (!(await getChatTimeRule(db, guildId))) {
                await interaction.editReply('❌ 投稿制限は設定されていません。');
                return true;
            }
            await removeChatTimeRule(db, guildId);
            await interaction.editReply('🗑️ サーバー全体の投稿制限を解除しました。');

        // ── status ───────────────────────────────────────────
        } else if (sub === 'status') {
            const rule = await getChatTimeRule(db, guildId);
            await interaction.editReply(
                rule
                    ? `📋 **投稿時間制限**: ${rule.start}〜${rule.end}（JST） ${isRestricted(rule) ? '🔒 現在 制限中' : '🟢 現在 制限外'}`
                    : '現在、投稿制限は設定されていません。'
            );
        }
    } catch (err) {
        console.error('[chat-time]', err);
        await interaction.editReply('❌ 処理中にエラーが発生しました。');
        return true;
    }

    sendCommandLog(interaction, interaction.commandName, db);
    return true;
}

module.exports = { handleChatTimeCommand };
