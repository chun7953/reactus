// Use only the generated Sheets client, not the package-wide API registry.
import { auth as googleAuth, sheets as createSheets } from 'googleapis/build/src/apis/sheets/index.js';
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

        const nextAuth = new googleAuth.GoogleAuth({
            credentials: {
                client_email: credentials.client_email,
                private_key: credentials.private_key,
            },
            scopes: [
                'https://www.googleapis.com/auth/spreadsheets',
                'https://www.googleapis.com/auth/calendar.calendars.readonly',
                'https://www.googleapis.com/auth/calendar.events',
            ],
        });

        const authClient = await nextAuth.getClient();
        const nextSheets = createSheets({ version: 'v4', auth: authClient });
        nextAuth.email = credentials.client_email;

        auth = nextAuth;
        sheets = nextSheets;

        console.log(`✅ Google Service Account authenticated successfully for ${auth.email}`);
        return { auth, sheets, spreadsheetId: config.sheets.spreadsheetId };
    })().finally(() => {
        initPromise = null;
    });

    return initPromise;
}
