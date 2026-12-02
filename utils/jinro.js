'use strict';

// ─── 防災人狼: 役職データ ──────────────────────────────────────
// 添付の「防災人狼ルール」PDFに基づく役職構成表・役職説明（最大15人対応版）

/**
 * 参加人数に応じた役職構成表
 * 人=人狼 / 狂=狂人 / 政=悪徳政治家 / 市=市民 / 占=占い師 / 霊=霊媒師 / 防=防災大臣 / ツ=ツイッタラー
 */
const ROLE_TABLE = {
    8:  { werewolf: 2, madman: 0, politician: 1, citizen: 2, seer: 1, medium: 0, minister: 1, twitterer: 1 },
    9:  { werewolf: 2, madman: 0, politician: 1, citizen: 2, seer: 1, medium: 1, minister: 1, twitterer: 1 },
    10: { werewolf: 2, madman: 0, politician: 1, citizen: 3, seer: 1, medium: 1, minister: 1, twitterer: 1 },
    11: { werewolf: 2, madman: 1, politician: 1, citizen: 3, seer: 1, medium: 1, minister: 1, twitterer: 1 },
    12: { werewolf: 2, madman: 1, politician: 1, citizen: 4, seer: 1, medium: 1, minister: 1, twitterer: 1 },
    13: { werewolf: 2, madman: 1, politician: 1, citizen: 5, seer: 1, medium: 1, minister: 1, twitterer: 1 },
    14: { werewolf: 2, madman: 1, politician: 1, citizen: 6, seer: 1, medium: 1, minister: 1, twitterer: 1 },
    15: { werewolf: 2, madman: 1, politician: 1, citizen: 7, seer: 1, medium: 1, minister: 1, twitterer: 1 },
};

const MIN_PLAYERS = Math.min(...Object.keys(ROLE_TABLE).map(Number));
const MAX_PLAYERS = Math.max(...Object.keys(ROLE_TABLE).map(Number));

/** 役職の表示名・絵文字・陣営・説明文（PDFの役職欄を要約） */
const ROLE_INFO = {
    werewolf: {
        name: '人狼',
        emoji: '🐺',
        team: '人狼陣営',
        description:
            '夜のターンに1人、殺害するプレイヤーを決めます。人狼同士はお互いが人狼であることを認知しています。' +
            '人狼が複数人いる場合も、殺害するプレイヤーは1人に絞ってください。',
    },
    madman: {
        name: '狂人（裏切り者）',
        emoji: '🤡',
        team: '人狼陣営',
        description:
            '人狼陣営の勝利条件達成で勝利しますが、プレイヤーを殺害することはできません。占いでは「人狼ではない」と判定されます。',
    },
    politician: {
        name: '悪徳政治家',
        emoji: '🕴️',
        team: '人狼陣営',
        description:
            '話し合い時に指定した2人の投票を、票数発表前にゲームマスターへ申告することで入れ替えることができます（自分の票とは入れ替え不可）。占いでは「政治家」と出ます。',
    },
    citizen: {
        name: '市民',
        emoji: '🧑',
        team: '市民陣営',
        description: '議論や投票を通じて人狼を見つけ出し、村から追放を目指します。',
    },
    seer: {
        name: '占い師',
        emoji: '🔮',
        team: '市民陣営',
        description: '毎晩1人だけプレイヤーを選び、そのプレイヤーが人狼か・第3陣営か等を知ることができます。',
    },
    medium: {
        name: '霊媒師',
        emoji: '🕯️',
        team: '市民陣営',
        description: '前日に処刑されたプレイヤーが人狼だったか否かを知ることができます。',
    },
    minister: {
        name: '防災大臣',
        emoji: '🏛️',
        team: '市民陣営',
        description:
            '夜前に任意のプレイヤーを「避難所」に避難させることができます。避難させたプレイヤーはその夜に人狼に襲撃されても守られますが、' +
            '翌日の昼の議論では発言できません（投票は可能）。占いでは「政治家」と出ます。',
    },
    twitterer: {
        name: 'ツイッタラー',
        emoji: '🐦',
        team: '第三陣営',
        description:
            '2日目以降、毎晩生存者を1人選択して偽情報で騙します。生存して生存者の過半数を騙せば勝利です。人狼の襲撃への耐性はありません。' +
            '避難所にいる人を騙そうとすると自身が死亡します。占いでは「第3陣営」と出ます。',
    },
};

/** 陣営の勝利条件（ヘルプ表示用） */
const WIN_CONDITIONS =
    '🐺 人狼陣営: 人狼と村人の人数が同数になること\n' +
    '🧑 市民陣営: 人狼を全滅させること\n' +
    '🐦 第三陣営: 生存者の過半数を騙すこと';

/**
 * 指定人数の役職プールを生成する（構成表どおりの内訳の配列）
 * @param {number} playerCount
 * @returns {string[] | null} roleKey の配列（人数分）
 */
function buildRolePool(playerCount) {
    const table = ROLE_TABLE[playerCount];
    if (!table) return null;
    const pool = [];
    for (const [roleKey, count] of Object.entries(table)) {
        for (let i = 0; i < count; i++) pool.push(roleKey);
    }
    return pool;
}

/** Fisher-Yatesシャッフル（非破壊） */
function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

/**
 * 選出されたプレイヤーID配列に役職をランダムに割り当てる
 * @param {string[]} playerIds
 * @returns {{ok: true, assignments: Map<string,string>} | {ok: false, reason: string}}
 */
function assignRoles(playerIds) {
    const count = playerIds.length;
    const pool = buildRolePool(count);
    if (!pool) {
        return {
            ok: false,
            reason: `参加人数は${MIN_PLAYERS}人〜${MAX_PLAYERS}人の範囲で選択してください（現在: ${count}人）。`,
        };
    }
    const shuffledRoles = shuffle(pool);
    const assignments = new Map();
    playerIds.forEach((id, i) => assignments.set(id, shuffledRoles[i]));
    return { ok: true, assignments };
}

/** 夜に能動的な行動を行う役職（占い師・防災大臣・人狼・ツイッタラー） */
const NIGHT_ACTION_ROLES = ['werewolf', 'seer', 'minister', 'twitterer'];

/** 行動の説明文（プレイヤーDMに送る見出し） */
const NIGHT_ACTION_PROMPT = {
    werewolf:  '🐺 今夜、襲撃するプレイヤーを選んでください。',
    seer:      '🔮 今夜、占うプレイヤーを選んでください。',
    minister:  '🏛️ 今夜、避難所に避難させるプレイヤーを選んでください（人狼の襲撃から守られます）。',
    twitterer: '🐦 今夜、デマで騙すプレイヤーを選んでください（避難所にいる人を選ぶと、あなたが死亡します）。',
};

/** 投票用のリアクション絵文字（最大15人分・A〜O） */
const VOTE_EMOJIS = [
    '🇦', '🇧', '🇨', '🇩', '🇪', '🇫', '🇬', '🇭', '🇮', '🇯', '🇰', '🇱', '🇲', '🇳', '🇴'
];

/**
 * 占い師の判定結果を返す
 * @param {string} roleKey 対象の役職キー
 */
function seerJudge(roleKey) {
    if (roleKey === 'werewolf') return '🐺 人狼';
    if (roleKey === 'politician' || roleKey === 'minister') return '🕴️ 政治家';
    if (roleKey === 'twitterer') return '🐦 第3陣営';
    return '⭕ 人狼ではない';
}

/**
 * 霊媒師の判定結果を返す（処刑されたプレイヤーが人狼だったか否か）
 * @param {string} roleKey 処刑されたプレイヤーの役職キー
 */
function mediumJudge(roleKey) {
    return roleKey === 'werewolf' ? '🐺 人狼だった' : '⭕ 人狼ではなかった';
}

module.exports = {
    ROLE_TABLE,
    ROLE_INFO,
    WIN_CONDITIONS,
    MIN_PLAYERS,
    MAX_PLAYERS,
    NIGHT_ACTION_ROLES,
    NIGHT_ACTION_PROMPT,
    VOTE_EMOJIS,
    buildRolePool,
    assignRoles,
    seerJudge,
    mediumJudge,
};
