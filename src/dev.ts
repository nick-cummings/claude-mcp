import app from './app.js';

const port = Number(process.env.PORT ?? 3000);
app.listen(port, '127.0.0.1', () => console.log(`Claude MCP listening at http://127.0.0.1:${port}; probe /mcp, authenticated Claude /claude/mcp, account /account/claude-key`));
