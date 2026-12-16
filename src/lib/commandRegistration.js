import { REST } from '@discordjs/rest';
import { Routes } from 'discord-api-types/v10';
import config from '../config.js';

let registration = { state: 'not_started', expectedCount: 0, registeredCount: null, missingCommands: [], errorCode: null, checkedAt: null };

export function getCommandRegistrationStatus() {
    return { ...registration, missingCommands: [...registration.missingCommands] };
}

export async function syncApplicationCommands(commands, {
    applicationId = config.discord.clientId,
    rest = null,
} = {}) {
    const body = [...commands.values()]
        .map(command => command?.data?.toJSON?.())
        .filter(Boolean);
    registration = { state: 'syncing', expectedCount: body.length, registeredCount: null, missingCommands: [], errorCode: null, checkedAt: null };
    try {
        if (!applicationId || (!rest && !config.discord.token)) {
            throw new Error('TOKEN and CLIENT_ID are required to register Discord commands.');
        }
        const api = rest || new REST({ version: '10' }).setToken(config.discord.token);
        const route = Routes.applicationCommands(applicationId);
        await api.put(route, { body });
        const registered = await api.get(route);
        if (!Array.isArray(registered)) throw new Error('Discord command readback was not an array.');
        const key = command => (command.type ?? 1) + ':' + command.name;
        const actual = new Set(registered.map(key));
        const missingCommands = body.filter(command => !actual.has(key(command))).map(command => command.name);
        registration = { ...registration, registeredCount: registered.length, missingCommands };
        if (missingCommands.length || registered.length !== body.length) {
            throw new Error('Discord command readback differs from the expected command set.');
        }
        registration = { ...registration, state: 'verified', checkedAt: new Date().toISOString() };
        return registered.length;
    } catch (error) {
        registration = {
            ...registration,
            state: 'failed',
            errorCode: Number.isSafeInteger(error?.code) ? error.code : null,
            checkedAt: new Date().toISOString(),
        };
        throw error;
    }
}
