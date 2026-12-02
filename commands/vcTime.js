'use strict';

const { EmbedBuilder } = require('discord.js');
const { sendCommandLog, sendLog } = require('../utils/permissions');
const {
    setVcTimeConfig,
    disableVcTimeConfig,
    getVcTimeConfig,
    isRestrictedNow,
} = require('../utils/vcTime');

/**
 * /vc-time set | off | status
 */
async function handleVcTimeCommand(interaction, db) {
    if (interaction.commandName !== 'vc-time') return false;

    if (!interaction.guild) {
        await interaction.editReply('❌ このコマンドはサーバー内でのみ使用できます。');
        return true;
    }

    const sub = interaction.options.getSubcommand();
    const guildId = interaction.guild.id;

    try {
        if (sub === 'set') {
            const startInput = interaction.options.getString('start', true);
            const endInput = interaction.options.getString('end', true);

            const saved = await setVcTimeConfig(db, guildId, interaction.guild.name, startInput, endInput);
            if (!saved) {
                await interaction.editReply('❌ 時刻の形式が正しくありません。`HH:MM`（例: `22:00`、`06:30`）の形式で指定してください。');
                return true;
            }

            const activeNow = isRestrictedNow(saved);
            await interaction.editReply(
                `✅ VC利用禁止時間を **${saved.startStr} 〜 ${saved.endStr}**（JST）に設定しました。\n` +
                `※ この時間帯は**管理者を含む全メンバー**のVC参加・通話が禁止されます。` +
                (activeNow ? '\n⚠️ **現在すでに禁止時間帯内のため、通話中のメンバーを順次切断します。**' : '')
            );

            Promise.resolve(sendLog(interaction.guild, new EmbedBuilder()
                .setTitle('🔇 VC利用禁止時間 設定')
                .addFields(
                    { name: '実行者', value: `${interaction.user}`, inline: true },
                    { name: '禁止時間帯 (JST)', value: `${saved.startStr} 〜 ${saved.endStr}`, inline: true },
                )
                .setColor(0xE67E22)
                .setTimestamp(), db)).catch(() => {});

        } else if (sub === 'off') {
            await disableVcTimeConfig(db, guildId);
            await interaction.editReply('🔊 VC利用禁止時間の設定を解除しました。');

            Promise.resolve(sendLog(interaction.guild, new EmbedBuilder()
                .setTitle('🔊 VC利用禁止時間 解除')
                .addFields(
                    { name: '実行者', value: `${interaction.user}`, inline: true },
                )
                .setColor(0x2ECC71)
                .setTimestamp(), db)).catch(() => {});

        } else if (sub === 'status') {
            const config = await getVcTimeConfig(db, guildId);
            const activeNow = isRestrictedNow(config);

            const embed = new EmbedBuilder()
                .setTitle('🔇 VC利用禁止時間 ステータス')
                .addFields(
                    { name: '状態', value: config.enabled ? (activeNow ? '🔴 制限中（現在禁止時間帯）' : '🟢 有効（待機中）') : '⚪ 無効', inline: true },
                    { name: '禁止時間帯 (JST)', value: config.enabled ? `${config.startStr} 〜 ${config.endStr}` : '未設定', inline: true }
                )
                .setColor(config.enabled ? (activeNow ? 0xE74C3C : 0x2ECC71) : 0x95A5A6);

            await interaction.editReply({ embeds: [embed] });
        }
    } catch (err) {
        console.error('[vc-time]', err);
        await interaction.editReply('❌ 設定の処理中にエラーが発生しました。').catch(() => {});
        return true;
    }

    Promise.resolve(sendCommandLog(interaction, `vc-time ${sub}`, db)).catch(() => {});
    return true;
}

module.exports = { handleVcTimeCommand };
