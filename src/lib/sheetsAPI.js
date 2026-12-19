import { createServiceAccountAuth, createSheets } from './googleRestClient.js';
import config from '../config.js';

let auth;
let sheets;
let initPromise = null;

export async function initializeSheetsAPI() {
    if (auth && sheets) {
        return { auth, sheets, spreadsheetId: config.sheets.spreadsheetId };
    }
    if (initPromise) {
        return initPromise;
    }

    initPromise = (async () => {
        const credentialsJson = config.sheets.credentials;
        if (!credentialsJson) {
            throw new Error('GOOGLE_SHEETS_CREDENTIALS environment variable not set.');
        }

        const decodedCredentials = Buffer.from(credentialsJson, 'base64').toString('utf-8');
        const credentials = JSON.parse(decodedCredentials);

        const nextAuth = createServiceAccountAuth({
            clientEmail: credentials.client_email,
            privateKey: credentials.private_key,
            scopes: [
                'https://www.googleapis.com/auth/spreadsheets',
                'https://www.googleapis.com/auth/calendar.calendars.readonly',
                'https://www.googleapis.com/auth/calendar.events',
            ],
        });
        // Like GoogleAuth#getClient for key credentials, no token is fetched
        // here; the first API call signs a JWT and caches the access token.
        const nextSheets = createSheets({ version: 'v4', auth: nextAuth });

        auth = nextAuth;
        sheets = nextSheets;

        console.log(`✅ Google Service Account authenticated successfully for ${auth.email}`);
        return { auth, sheets, spreadsheetId: config.sheets.spreadsheetId };
    })().finally(() => {
        initPromise = null;
    });

    return initPromise;
}
