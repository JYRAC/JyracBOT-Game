'use strict';

const { PermissionsBitField } = require('discord.js');

const COLLECTION = 'chat_time_settings';
const TZ_OFFSET_MS = 9 * 60 * 60 * 1000; // JST (UTC+9)

/** guildId → { start: 'HH:MM', end: 'HH:MM' }（サーバー全体に適用） */
const cache = new Map();

/** 警告の連投防止用: `${channelId}:${userId}` → 最終通知時刻 */
const warnedAt = new Map();
const WARN_COOLDOWN_MS = 30_000;

/** 'HH:MM' → 0:00 からの経過分。不正なら null */
function parseTime(str) {
    const m = /^([01]?\d|2[0-3])[:：]([0-5]\d)$/.exec(String(str ?? '').trim());
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
}

/** 経過分 → 'HH:MM' */
function formatMinutes(min) {
    return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

/** 現在のJST時刻を 0:00 からの経過分で返す */
function nowMinutesJST(date = new Date()) {
    const jst = new Date(date.getTime() + TZ_OFFSET_MS);
    return jst.getUTCHours() * 60 + jst.getUTCMinutes();
}

/** 現在が制限時間帯かどうか（日付をまたぐ設定 例: 22:00〜06:00 にも対応） */
function isRestricted(rule, date = new Date()) {
    if (!rule) return false;
    const s = parseTime(rule.start);
    const e = parseTime(rule.end);
    if (s === null || e === null || s === e) return false;
    const now = nowMinutesJST(date);
    return s < e ? (now >= s && now < e) : (now >= s || now < e);
}

/** 管理権限（管理者 / サーバーオーナー）を持っているか */
function hasAdminPermission(member) {
    if (!member) return false;
    return member.id === member.guild.ownerId
        || member.permissions.has(PermissionsBitField.Flags.Administrator);
}

/** Firestore の設定をリアルタイム購読してキャッシュする（起動時に1回呼ぶ） */
function startChatTimeSync(db) {
    db.collection(COLLECTION).onSnapshot(
        snap => {
            snap.docChanges().forEach(change => {
                const d = change.doc.data();
                if (change.type === 'removed' || !d.start || !d.end) cache.delete(change.doc.id);
                else cache.set(change.doc.id, { start: d.start, end: d.end });
            });
            console.log(`[chat-time] 設定を同期しました（${cache.size} サーバー）`);
        },
        err => console.error('[chat-time] 設定の同期エラー:', err.message)
    );
}

/** サーバー全体の投稿禁止時間を保存する（旧チャンネル単位の設定は上書きで破棄） */
async function setChatTimeRule(db, guildId, start, end) {
    await db.collection(COLLECTION).doc(guildId).set({ start, end, updatedAt: Date.now() });
}

async function removeChatTimeRule(db, guildId) {
    await db.collection(COLLECTION).doc(guildId).delete();
}

async function getChatTimeRule(db, guildId) {
    const doc = await db.collection(COLLECTION).doc(guildId).get();
    const d = doc.exists ? doc.data() : null;
    return d?.start && d?.end ? { start: d.start, end: d.end } : null;
}

/**
 * messageCreate 用: 制限時間帯に管理権限のないユーザーが投稿したら削除する
 * @param {import('discord.js').Message} message
 */
async function handleChatTimeMessage(message) {
    if (!message.guild || message.author.bot || message.system || message.webhookId) return;

    const rule = cache.get(message.guild.id);
    if (!rule || !isRestricted(rule)) return;

    const member = message.member ?? await message.guild.members.fetch(message.author.id).catch(() => null);
    if (hasAdminPermission(member)) return;

    const me = message.guild.members.me;
    if (!message.channel.permissionsFor(me)?.has(PermissionsBitField.Flags.ManageMessages)) {
        console.warn(`[chat-time] ManageMessages 権限がないため削除できません: #${message.channel.name}`);
        return;
    }

    await message.delete().catch(e => console.error('[chat-time] 削除失敗:', e.message));

    // 同一ユーザーへの警告は一定時間に1回だけ、数秒後に自動で消す
    const key = `${message.channel.id}:${message.author.id}`;
    const last = warnedAt.get(key) ?? 0;
    if (Date.now() - last < WARN_COOLDOWN_MS) return;
    warnedAt.set(key, Date.now());

    const notice = await message.channel.send(
        `🔒 ${message.author} 現在は投稿禁止時間です（${rule.start}〜${rule.end} JST）。管理権限を持つ人のみ投稿できます。`
    ).catch(() => null);
    if (notice) setTimeout(() => notice.delete().catch(() => {}), 7000);
}

module.exports = {
    parseTime, formatMinutes, isRestricted, hasAdminPermission,
    startChatTimeSync, setChatTimeRule, removeChatTimeRule, getChatTimeRule,
    handleChatTimeMessage,
};
