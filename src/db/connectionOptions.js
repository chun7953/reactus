import { readFileSync } from 'node:fs';
import tls from 'node:tls';

// Supabase signs its database certificates with its own root. It is the
// prod-ca-2021.crt offered in the Supabase dashboard and expires 2031-04-26.
const SUPABASE_ROOT_CA = readFileSync(new URL('./certs/supabase-root-2021-ca.crt', import.meta.url), 'utf8');

// pg lets SSL parameters in the connection string replace the ssl option, so
// sslmode=no-verify in the URL would silently turn verification off again.
function withoutSslParameters(connectionString) {
    const queryStart = connectionString.indexOf('?');
    if (queryStart < 0) return connectionString;
    const kept = connectionString.slice(queryStart + 1).split('&')
        .filter(parameter => !/^(?:ssl|sslmode|sslcert|sslkey|sslrootcert|uselibpqcompat)(?:=|$)/i.test(parameter));
    return connectionString.slice(0, queryStart) + (kept.length ? `?${kept.join('&')}` : '');
}

// Verifies the certificate chain and host name. Certificates from public
// authorities and NODE_EXTRA_CA_CERTS are accepted too.
export function databaseConnectionOptions(connectionString) {
    return {
        connectionString: withoutSslParameters(connectionString),
        ssl: {
            rejectUnauthorized: true,
            ca: [...tls.getCACertificates('default'), SUPABASE_ROOT_CA],
        },
    };
}
