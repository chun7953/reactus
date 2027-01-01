import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import tls from 'node:tls';
import test from 'node:test';

import pg from 'pg';

import { databaseConnectionOptions } from '../src/db/connectionOptions.js';

test('database connections verify the server against public roots and the Supabase root', () => {
    const { ssl } = databaseConnectionOptions('postgresql://u:p@db.example.com/postgres');
    assert.equal(ssl.rejectUnauthorized, true);
    assert.equal(ssl.checkServerIdentity, undefined);
    assert.equal(ssl.ca.length, tls.getCACertificates('default').length + 1);

    const supabaseRoot = new X509Certificate(ssl.ca.at(-1));
    assert.match(supabaseRoot.subject, /CN=Supabase Root 2021 CA/);
    assert.equal(supabaseRoot.fingerprint256.replaceAll(':', ''), '807025AD50D4ED219D2C9C7D299C004F824EB00CF7F65AFEF607D07B72E6CAFA');
});

test('SSL parameters in the connection string cannot turn verification off', () => {
    for (const query of ['?sslmode=no-verify', '?ssl=0', '?uselibpqcompat=true&sslmode=require', '?sslmode=disable&options=-c%20a%3Db']) {
        const client = new pg.Client(databaseConnectionOptions(`postgresql://u:p%3F@db.example.com:6543/postgres${query}`));
        assert.equal(client.ssl.rejectUnauthorized, true, query);
        assert.equal(client.ssl.checkServerIdentity, undefined, query);
        assert.equal(client.password, 'p?');
        assert.equal(client.port, 6543);
        assert.equal(client.database, 'postgres');
    }
    const { connectionString } = databaseConnectionOptions('postgresql://h/d?sslmode=disable&application_name=x');
    assert.equal(connectionString, 'postgresql://h/d?application_name=x');
});
