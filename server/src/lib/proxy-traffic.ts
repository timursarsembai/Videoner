// Учёт расхода платных прокси (владелец 01.12.2026). IPRoyal предупредил о
// высокой нагрузке на заказ, а сервер не знал, сколько через какой адрес
// уходит. Байты берём из хода скачивания yt-dlp (downloaded_bytes): у
// ролика YouTube это два файла подряд — видео и звук, — и счётчик второго
// начинается с нуля, поэтому сумма — по каждому файлу отдельно.
// Копим в памяти, раз в минуту сбрасываем в базу (ProxyTrafficService).

export class AttemptBytes {
  private done = 0;
  private current = 0;

  feed(downloaded: number): void {
    if (!Number.isFinite(downloaded) || downloaded < 0) return;
    // Счётчик пошёл заново — начался следующий файл.
    if (downloaded < this.current) this.done += this.current;
    this.current = downloaded;
  }

  total(): number {
    return this.done + this.current;
  }
}

export type TrafficDelta = { day: string; host: string; bytes: number; downloads: number; infos: number };

export class ProxyTrafficTally {
  private readonly pending = new Map<string, TrafficDelta>();

  private entry(host: string, now: Date): TrafficDelta {
    const day = now.toISOString().slice(0, 10);
    const key = `${day}|${host}`;
    let e = this.pending.get(key);
    if (!e) {
      e = { day, host, bytes: 0, downloads: 0, infos: 0 };
      this.pending.set(key, e);
    }
    return e;
  }

  addDownload(host: string, bytes: number, now = new Date()): void {
    const e = this.entry(host, now);
    e.downloads++;
    e.bytes += Math.max(0, Math.round(bytes));
  }

  addInfo(host: string, now = new Date()): void {
    this.entry(host, now).infos++;
  }

  // Забирает накопленное; при сбое записи его возвращают через restore.
  drain(): TrafficDelta[] {
    const all = [...this.pending.values()];
    this.pending.clear();
    return all;
  }

  restore(deltas: TrafficDelta[]): void {
    for (const d of deltas) {
      const e = this.entry(d.host, new Date(`${d.day}T00:00:00Z`));
      e.bytes += d.bytes;
      e.downloads += d.downloads;
      e.infos += d.infos;
    }
  }
}

// Один на процесс: пишет YtdlpProcessService, сбрасывает ProxyTrafficService.
export const proxyTraffic = new ProxyTrafficTally();
