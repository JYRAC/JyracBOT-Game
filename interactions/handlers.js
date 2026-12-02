'use strict';

// JyracBOT の interactions/handlers.js から、人狼（jinro_）と VC 自動作成（vca_）の分だけ取り出したもの
const { MessageFlags } = require('discord.js');
const { handleJinroButton, handleJinroUserSelect, handleJinroStringSelect } = require('../commands/jinro');
const { handleVcAutoButton, handleVcAutoModal, handleVcAutoUserSelect } = require('../commands/vcAuto');

async function handleButton(interaction, db, jinroSessions, jinroVoteMessages) {
    const { customId } = interaction;
    if (customId.startsWith('jinro_')) {
        if (await handleJinroButton(interaction, jinroSessions, db, jinroVoteMessages)) return;
    }
    if (customId.startsWith('vca_')) {
        if (await handleVcAutoButton(interaction, db)) return;
    }
}

async function handleModal(interaction, db) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (interaction.customId.startsWith('vca_modal_')) {
        await handleVcAutoModal(interaction, db);
        return;
    }
}

async function handleUserSelect(interaction, jinroSessions, db) {
    if (
        interaction.customId.startsWith('jinro_select_') ||
        interaction.customId.startsWith('jinro_subgm_select_')
    ) {
        if (await handleJinroUserSelect(interaction, jinroSessions, db)) return;
    }
    if (interaction.customId.startsWith('vca_')) {
        if (await handleVcAutoUserSelect(interaction, db)) return;
    }
}

async function handleSelectMenu(interaction, db, jinroSessions) {
    if (
        interaction.customId.startsWith('jinro_nightsel_') ||
        interaction.customId.startsWith('jinro_executesel_') ||
        interaction.customId.startsWith('jinro_setrole_')
    ) {
        if (await handleJinroStringSelect(interaction, jinroSessions, db)) return;
    }
}

module.exports = { handleButton, handleModal, handleSelectMenu, handleUserSelect };
