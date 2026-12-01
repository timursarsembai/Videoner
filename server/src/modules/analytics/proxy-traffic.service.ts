import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { proxyTraffic } from '../../lib/proxy-traffic';

// Сбрасывает накопленный расход прокси (lib/proxy-traffic.ts) в базу раз в
// минуту и отдаёт его панели: по каждому адресу за сутки и за месяц.
@Injectable()
export class ProxyTrafficService implements OnModuleDestroy {
  constructor(private readonly prisma: PrismaService) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async flush(): Promise<void> {
    const deltas = proxyTraffic.drain();
    if (!deltas.length) return;
    try {
      for (const d of deltas) {
        await this.prisma.$executeRaw`
          INSERT INTO "ProxyTraffic" ("day", "host", "bytes", "downloads", "infos")
          VALUES (${d.day}::date, ${d.host}, ${BigInt(d.bytes)}, ${d.downloads}, ${d.infos})
          ON CONFLICT ("day", "host") DO UPDATE SET
            "bytes" = "ProxyTraffic"."bytes" + EXCLUDED."bytes",
            "downloads" = "ProxyTraffic"."downloads" + EXCLUDED."downloads",
            "infos" = "ProxyTraffic"."infos" + EXCLUDED."infos"`;
      }
    } catch (e: any) {
      // Не потерять: вернём и запишем со следующей минутой. Часть строк
      // могла уже записаться — тогда её учтём дважды; это лучше, чем ноль.
      proxyTraffic.restore(deltas);
      console.warn(`[proxy-traffic] не записал расход: ${e?.message ?? e}`);
    }
  }

  // Выкатка перезапускает сервер — последнюю минуту не теряем.
  async onModuleDestroy(): Promise<void> {
    await this.flush();
  }

  // Для панели: по адресу — сегодня (UTC), последние 7 дней, текущий
  // календарный месяц и по дням за 31 день.
  async summary() {
    const rows = await this.prisma.$queryRaw<
      { day: Date; host: string; bytes: number; downloads: number; infos: number }[]
    >(Prisma.sql`
      SELECT "day", "host", "bytes"::float8 AS bytes, "downloads", "infos"
      FROM "ProxyTraffic"
      WHERE "day" >= (CURRENT_DATE - INTERVAL '40 days')
      ORDER BY "day" ASC`);
    return rows.map((r) => ({ ...r, day: r.day.toISOString().slice(0, 10) }));
  }
}
