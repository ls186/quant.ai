import './offlineTrading.mjs';
import net from 'node:net';
import tls from 'node:tls';
import {syncBuiltinESMExports} from 'node:module';
// Also deny raw sockets (including WebSocket transports). Hono tests use in-memory requests.
const deny=()=>{throw new Error('Safety suite forbids network sockets');};
net.Socket.prototype.connect=deny;
tls.connect=deny;
syncBuiltinESMExports();
Object.assign(process.env,{
  EXCHANGE:'binance',BINANCE_USE_TESTNET:'true',OKX_USE_TESTNET:'true',GATE_USE_TESTNET:'true',
  BINANCE_USE_WEBSOCKET:'false',OKX_USE_WEBSOCKET:'false',GATE_USE_WEBSOCKET:'false',
  GATE_API_KEY:'offline-fixture',GATE_API_SECRET:'offline-fixture',
  OPENAI_API_KEY:'offline-fixture',OPENAI_BASE_URL:'https://model.invalid/v1',
  TELEGRAM_ENABLED:'false',AGENT_LIVE_TRADING_ENABLED:'false',TRADING_STRATEGY:'balanced',
});
