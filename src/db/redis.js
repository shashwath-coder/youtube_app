import Redis from "ioredis";

// REDIS_URL is injected by docker-compose as redis://redis:6379
// ("redis" = the compose service name, just like "mongo" for MongoDB)
const redis = new Redis(process.env.REDIS_URL || "redis://redis:6379");

redis.on("connect", () => console.log("yayy! redis connected"));
redis.on("error", (e) => console.error("redis error:", e.message));

export { redis };
