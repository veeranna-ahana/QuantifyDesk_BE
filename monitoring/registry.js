const client = require("prom-client");

function createRegistry() {
  return new client.Registry();
}

module.exports = { createRegistry, client };
