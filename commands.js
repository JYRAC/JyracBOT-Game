'use strict';

// 元の JyracBOT の index.js から、この Bot のぶんだけ取り出したもの
const { SlashCommandBuilder, ChannelType, InteractionContextType } = require('discord.js');

const commands = [
    new SlashCommandBuilder()
        .setName('game-jinro')
        .setDescription('防災人狼のゲームマスターパネルを作成します（プレイヤー選択プルダウン付き・公開表示）')
        .setContexts(InteractionContextType.Guild),

    new SlashCommandBuilder()
        .setName('vc-auto')
        .setDescription('通話VCの自動作成（参加で同名VCを複製・設定パネル設置・終了時にエクスポートをDM送信して削除）')
        .setContexts(InteractionContextType.Guild)
        .addSubcommand(sub => sub
            .setName('set')
            .setDescription('待機VCを登録します（誰かが入ると同名の新しいVCが作られます）')
            .addChannelOption(o => o.setName('channel').setDescription('対象のボイスチャンネル').addChannelTypes(ChannelType.GuildVoice).setRequired(true))
        )
        .addSubcommand(sub => sub
            .setName('off')
            .setDescription('待機VCの登録を解除します（VC自体は削除されません）')
            .addChannelOption(o => o.setName('channel').setDescription('解除するVC（省略するとこのサーバーの全て）').addChannelTypes(ChannelType.GuildVoice))
        )
        .addSubcommand(sub => sub
            .setName('status')
            .setDescription('待機中・使用中のVCを表示します')
        ),

    new SlashCommandBuilder()
        .setName('vc-time')
        .setDescription('指定した時間帯は、サーバー全体で全メンバー（管理者含む）のVC参加・通話を禁止します（JST）')
        .setContexts(InteractionContextType.Guild)
        .addSubcommand(sub => sub
            .setName('set')
            .setDescription('VC禁止時間を設定します')
            .addStringOption(o => o.setName('start').setDescription('開始時刻 HH:MM（例: 22:00）').setRequired(true))
            .addStringOption(o => o.setName('end').setDescription('終了時刻 HH:MM（例: 06:00 ※日付をまたぐ指定も可）').setRequired(true))
        )
        .addSubcommand(sub => sub
            .setName('off')
            .setDescription('VC禁止時間の設定を解除します')
        )
        .addSubcommand(sub => sub
            .setName('status')
            .setDescription('現在のVC禁止時間の設定を表示します')
        ),

    new SlashCommandBuilder()
        .setName('chat-time')
        .setDescription('指定した時間帯は、サーバー全体で管理権限を持つ人以外の投稿を禁止します（JST）')
        .addSubcommand(sub => sub
            .setName('set')
            .setDescription('投稿禁止時間を設定します')
            .addStringOption(o => o.setName('start').setDescription('開始時刻 HH:MM（例: 22:00）').setRequired(true))
            .addStringOption(o => o.setName('end').setDescription('終了時刻 HH:MM（例: 06:00 ※日付をまたぐ指定も可）').setRequired(true))
        )
        .addSubcommand(sub => sub
            .setName('off')
            .setDescription('投稿禁止時間の設定を解除します')
        )
        .addSubcommand(sub => sub
            .setName('status')
            .setDescription('現在の投稿禁止時間の設定を表示します')
        ),
].map(c => c.toJSON());

module.exports = { commands };
