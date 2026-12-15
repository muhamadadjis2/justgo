import "dotenv/config";

// Harus terjadi sebelum src/config.ts & src/db.ts di-import oleh file test.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.NODE_ENV = "test";
process.env.TELEGRAM_BOT_TOKEN = "";
process.env.TELEGRAM_WEBHOOK_SECRET = "x".repeat(40);
process.env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.ADMIN_TELEGRAM_CHAT_IDS = "";
// Ongkir di test alur dibuat flat (jasa 8.000 + platform 2.000) oleh resetDb() di tests/helpers.ts.
