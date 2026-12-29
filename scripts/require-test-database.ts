if (!process.env.TEST_DATABASE_URL) {
  console.error('TEST_DATABASE_URL is required. Use a disposable PostgreSQL database; this command must not skip the database integration tests.');
  process.exitCode = 1;
}
