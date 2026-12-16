// Independent synthetic listener. It is deliberately noncooperative with
// the bridge, but self-exits on failure so fixtures cannot leak indefinitely.
const fs = require("node:fs");
const net = require("node:net");

const [port, witness] = process.argv.slice(2);
net.createServer(client => client.end())
    .listen(Number(port), "127.0.0.1", () => fs.writeFileSync(witness, "listening"));
setTimeout(() => process.exit(0), 20_000);
