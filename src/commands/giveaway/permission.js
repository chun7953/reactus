// src/commands/giveaway/permission.js (修正後)

import { SlashCommandBuilder, MessageFlags, PermissionsBitField } from 'discord.js';
import { triggerAutoBackup } from '../../lib/autoBackup.js';
import { get, getDBPool } from '../../lib/settingsCache.js';

export default {
    data: new SlashCommandBuilder()
        .setName('giveaway-permission')
        .setDescription('Giveawayの作成・管理権限を持つロールを設定します。')
        .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
        .addSubcommand(subcommand =>
            subcommand
                .setName('add')
                .setDescription('権限を持つロールを追加します。')
                .addRoleOption(option => option.setName('role').setDescription('追加するロール').setRequired(true))
        )
        .addSubcommand(subcommand =>
            subcommand
                .setName('remove')
                .setDescription('権限を持つロールを削除します。')
                .addRoleOption(option => option.setName('role').setDescription('削除するロール').setRequired(true))
        )
        .addSubcommand(subcommand =>
            subcommand
                .setName('list')
                .setDescription('権限を持つロールの一覧を表示します。')
        ),
    async execute(interaction) {
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        const subcommand = interaction.options.getSubcommand();
        const role = interaction.options.getRole('role');
        const config = await get.guildConfig(interaction.guildId);
        const managerRoles = new Set(config?.giveaway_manager_roles || []);
        const pool = await getDBPool();

        if (subcommand === 'add') {
            if (managerRoles.has(role.id)) {
                return interaction.editReply(`ロール ${role} は既に登録されています。`);
            }
            managerRoles.add(role.id);
            const newRoles = Array.from(managerRoles);

            await pool.query(
                'INSERT INTO guild_configs (guild_id, giveaway_manager_roles) VALUES ($1, $2) ON CONFLICT (guild_id) DO UPDATE SET giveaway_manager_roles = EXCLUDED.giveaway_manager_roles',
                [interaction.guildId, newRoles]
            );
            const backupSuccess = await triggerAutoBackup(interaction.guildId);
            const backupMessage = backupSuccess ? '\n設定は自動でバックアップされました。' : '\n注意: 設定のバックアップに失敗しました。';

            await interaction.editReply(`✅ ロール ${role} にGiveawayの管理権限を付与しました。${backupMessage}`);

        } else if (subcommand === 'remove') {
            if (!managerRoles.has(role.id)) {
                return interaction.editReply(`ロール ${role} は登録されていません。`);
            }
            managerRoles.delete(role.id);
            const newRoles = Array.from(managerRoles);

            await pool.query('UPDATE guild_configs SET giveaway_manager_roles = $1 WHERE guild_id = $2', [newRoles, interaction.guildId]);
            const backupSuccess = await triggerAutoBackup(interaction.guildId);
            const backupMessage = backupSuccess ? '\n設定は自動でバックアップされました。' : '\n注意: 設定のバックアップに失敗しました。';

            await interaction.editReply(`✅ ロール ${role} からGiveawayの管理権限を削除しました。${backupMessage}`);

        } else if (subcommand === 'list') {
            if (managerRoles.size === 0) {
                return interaction.editReply('現在、Giveawayの管理権限を持つロールは設定されていません。サーバー管理者のみが作成できます。');
            }
            const roleMentions = Array.from(managerRoles).map(id => `<@&${id}>`).join('\n');
            await interaction.editReply(`**Giveaway管理権限を持つロール一覧:**\n${roleMentions}`);
        }
    },
};