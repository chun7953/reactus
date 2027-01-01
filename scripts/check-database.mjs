// Fly runs this on a temporary machine before each deploy. A failure stops the
// deploy while the previous version keeps running.
import { checkDatabaseConnection } from '../src/db/database.js';

try {
    await checkDatabaseConnection();
    console.log('✅ Database connection and certificate verified.');
} catch (error) {
    console.error('❌ Database connection check failed:', error);
    process.exitCode = 1;
}
