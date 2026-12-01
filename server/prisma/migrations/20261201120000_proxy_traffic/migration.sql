-- Расход прокси по дням (lib/proxy-traffic.ts): сколько байт скачано через
-- каждый адрес, сколько скачиваний и запросов сведений о роликах.
CREATE TABLE "ProxyTraffic" (
    "day" DATE NOT NULL,
    "host" TEXT NOT NULL,
    "bytes" BIGINT NOT NULL DEFAULT 0,
    "downloads" INTEGER NOT NULL DEFAULT 0,
    "infos" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "ProxyTraffic_pkey" PRIMARY KEY ("day", "host")
);
