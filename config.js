'use strict';

// ─── コマンド分類 ──────────────────────────────────────────────

/** 誰でも使えるコマンド（権限チェック不要）。ip-allow は、Firebase の command_access ではなく、自前でサーバーとロールを確かめる */
const PUBLIC_COMMANDS = ['request', 'help', 'card-report', 'game-jinro', 'recruit', 'form', 'role-expiry', 'welcome', 'ip-allow'];

/** モーダルを表示するコマンド（deferReply不可） */
const MODAL_COMMANDS = ['notice', 'broadcast', 'request', 'entry-message', 'schedule', 'recruit', 'welcome'];

/** オーナー専用コマンド（grant-access / revoke-access / list-access） */
const OWNER_COMMANDS = ['grant-access', 'revoke-access', 'list-access'];

// ─── Bot アクティビティリスト ──────────────────────────────────

const ACTIVITIES = [
    "JYRAC公式Instは'2024nsfproject'で検索！",
    "JYRAC公式Instは'Jyrac_official'で検索！",
    "お問い合わせはDiscordID: pitayakun7 まで",
    "広告募集中",
];

// ─── /vc-auto のエクスポート送信先 ────────────────────────────
// 通話終了時のエクスポートは、①環境変数 ADMIN_USER_ID のユーザーへのDM ②下記チャンネル ③VCの作成者（通話の開始者）へのDM に送信されます。

/**
 * エクスポートを投稿するチャンネルのID（別サーバーのチャンネルでも、Botがそのサーバーに参加していれば可）。
 * 空文字にするとチャンネルへの送信は行いません。
 */
const VC_AUTO_EXPORT_CHANNEL_ID = '1562333427091378266';

/** VCの作成者（通話の開始者）本人にもDMで送るか（false にすると ①② のみ。作成者が管理者本人の場合は重複して送りません） */
const VC_AUTO_DM_OWNER = true;

module.exports = {
    VC_AUTO_EXPORT_CHANNEL_ID,
    VC_AUTO_DM_OWNER,
    PUBLIC_COMMANDS,
    MODAL_COMMANDS,
    OWNER_COMMANDS,
    ACTIVITIES,
};
