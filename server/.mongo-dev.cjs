const { MongoMemoryServer } = require("mongodb-memory-server");
MongoMemoryServer.create({ instance: { port: 27017, dbName: "cloudsnip" } }).then(m => console.log("mongo up", m.getUri()));
