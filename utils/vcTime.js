'use strict';

const COLLECTION = 'vc_time_settings';
const cache = new Map(); // guildId -> { enabled, startMin, endMin, startStr, endStr }

/**
 * HH:MM 形式の文字列を 0〜1439 の分数に変換
 */
function parseTimeToMinutes(str) {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(str.trim());
    if (!m) return null;
    const h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    return h * 60 + min;
}

/**
 * 現在の日本時間（JST）の「0:00からの経過分数」を返す
 */
function getCurrentJstMinutes() {
    const now = new Date();
    const jst = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
    return jst.getHours() * 60 + jst.getMinutes();
}

/**
 * 指定分数が制限時間帯内かどうか判定（22:00〜06:00 のような日またぎ対応）
 */
function isRestrictedNow(config) {
    if (!config || !config.enabled) return false;
    const nowMin = getCurrentJstMinutes();
    const { startMin, endMin } = config;

    if (startMin === endMin) return true; // 24時間制限
    if (startMin < endMin) {
        return nowMin >= startMin && nowMin < endMin;
    } else {
        // 日付をまたぐ場合（例: 22:00 〜 06:00）
        return nowMin >= startMin || nowMin < endMin;
    }
}

/**
 * Firestore から全サーバーの設定を読み込み、定期チェック（開始時刻での強制切断）を開始する
 */
function startVcTimeSync(client, db) {
    // 初期ロード
    db.collection(COLLECTION).get()
        .then(snap => {
            snap.forEach(doc => {
                const data = doc.data();
                if (data.enabled) {
                    cache.set(doc.id, data);
                }
            });
            console.log(`[vc-time] 設定ロード完了 (${cache.size}件有効)`);
        })
        .catch(err => console.error('[vc-time] 初期ロードエラー:', err));

    // 30秒ごとに制限時間帯突入をチェックし、通話中の全メンバー（管理者含む・Bot除く）を切断する
    setInterval(async () => {
        if (!client.isReady()) return;

        for (const [guildId, config] of cache.entries()) {
            if (!isRestrictedNow(config)) continue;

            const guild = client.guilds.cache.get(guildId);
            if (!guild) continue;

            for (const [, voiceState] of guild.voiceStates.cache) {
                const member = voiceState.member;
                if (!member || member.user.bot || !voiceState.channelId) continue;

                try {
                    await voiceState.disconnect('VC利用禁止時間帯のため自動切断');
                    await member.send(
                        `🔇 **${guild.name}** は現在VC利用禁止時間帯（**${config.startStr} 〜 ${config.endStr}** JST）のため、通話を自動切断しました。`
                    ).catch(() => {});
                } catch (e) {
                    console.error(`[vc-time] 定期切断エラー (${member.user.tag}):`, e.message);
                }
            }
        }
    }, 30 * 1000);
}

/**
 * 設定を保存・有効化
 */
async function setVcTimeConfig(db, guildId, guildName, startStr, endStr) {
    const startMin = parseTimeToMinutes(startStr);
    const endMin = parseTimeToMinutes(endStr);
    if (startMin === null || endMin === null) return null;

    const normalizedStart = `${String(Math.floor(startMin / 60)).padStart(2, '0')}:${String(startMin % 60).padStart(2, '0')}`;
    const normalizedEnd = `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;

    const data = {
        guildName,
        enabled: true,
        startStr: normalizedStart,
        endStr: normalizedEnd,
        startMin,
        endMin,
        updatedAt: Date.now(),
    };

    await db.collection(COLLECTION).doc(guildId).set(data, { merge: true });
    cache.set(guildId, data);
    return data;
}

/**
 * 設定を無効化
 */
async function disableVcTimeConfig(db, guildId) {
    await db.collection(COLLECTION).doc(guildId).set({
        enabled: false,
        updatedAt: Date.now(),
    }, { merge: true });
    cache.delete(guildId);
}

/**
 * 現在の設定を取得
 */
async function getVcTimeConfig(db, guildId) {
    if (cache.has(guildId)) return cache.get(guildId);
    const doc = await db.collection(COLLECTION).doc(guildId).get();
    if (!doc.exists) return { enabled: false };
    const data = doc.data();
    if (data.enabled) cache.set(guildId, data);
    return data;
}

/**
 * VoiceStateUpdate 時に呼ばれ、禁止時間帯のVC参加・移動を即座にブロックする（管理者含む）
 */
async function handleVcTimeVoiceUpdate(oldState, newState) {
    // VCに入室または別VCへ移動した時のみ対象（退出時は無視）
    if (!newState.channelId || oldState.channelId === newState.channelId) return;

    const guild = newState.guild;
    const member = newState.member;
    if (!guild || !member || member.user.bot) return;

    const config = cache.get(guild.id);
    if (!isRestrictedNow(config)) return;

    try {
        await newState.disconnect('VC利用禁止時間帯のため自動切断');
        await member.send(
            `🔇 **${guild.name}** は現在VC利用禁止時間帯（**${config.startStr} 〜 ${config.endStr}** JST）のため、ボイスチャンネルに参加できません。`
        ).catch(() => {});
    } catch (e) {
        console.error(`[vc-time] 入室ブロック切断エラー (${member.user.tag}):`, e.message);
    }
}

module.exports = {
    startVcTimeSync,
    setVcTimeConfig,
    disableVcTimeConfig,
    getVcTimeConfig,
    handleVcTimeVoiceUpdate,
    isRestrictedNow,
};
