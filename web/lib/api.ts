import { ApiError, DownloadResponse } from "@/types/api";
import { VideoInfo } from "@/types/youtube";
import { DownloadItem } from "@/types";
import axios, { AxiosInstance, AxiosError } from "axios";
import { waitForRedditInfo, REDDIT_INFO_WAIT_MS } from "./reddit-info-job";
import { isRedditUrl } from "./validations/url";

interface ProgressCallbacks {
  onProgress: (progress: ProgressData) => void;
  onComplete: (downloadUrl: string) => void;
  onError: (error: string) => void;
  onInit?: (eventSource: EventSource) => void;
}

interface ProgressData {
  percentage: number;
  isConverting?: boolean;
  status?: string;
}

export type Playlist = { id: string; title: string; count: number; entries: { url: string; title: string; duration?: number }[] };

class ApiClient {
  private client: AxiosInstance;

  constructor() {
    this.client = axios.create({
      baseURL: `${process.env.NEXT_PUBLIC_APP_URL}/api`,
      headers: {
        "Content-Type": "application/json",
      },
    });

    this.client.interceptors.response.use(
      (response) => response,
      (error: AxiosError<ApiError>) => {
        if (error.response) {
          throw {
            message: error.response.data.message || "An error occurred",
            statusCode: error.response.status,
          };
        }
        throw {
          message: "Network error",
          statusCode: 500,
        };
      }
    );
  }

  async getVideoInfo(url: string, turnstileToken: string): Promise<VideoInfo> {
    const deadline = Date.now() + REDDIT_INFO_WAIT_MS;
    try {
      // const platform = detectPlatform(url)!;
      const response = await this.client.post<VideoInfo | { jobId: string }>(`/info`, {
        url,
        turnstileToken,
      }, isRedditUrl(url) ? { timeout: 20000 } : {});
      if (response.status === 202 && 'jobId' in response.data) {
        const jobId = response.data.jobId;
        return await waitForRedditInfo<VideoInfo>(async timeoutMs =>
          (await this.client.get(`/info/jobs/${encodeURIComponent(jobId)}`, { timeout: timeoutMs })).data, { deadline });
      }
      return response.data as VideoInfo;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  // Плейлист YouTube: только список видео (server info.controller getPlaylist).
  async getPlaylist(url: string, turnstileToken: string): Promise<Playlist> {
    try {
      const response = await this.client.post<Playlist>("/info/playlist", { url, turnstileToken });
      return response.data;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  // lang — язык интерфейса сайта, только для статистики по языкам на
  // дашборде (сервер пишет его в Download.lang).
  async downloadVideo(
    url: string,
    quality: string,
    extension: string,
    lang?: string
  ): Promise<DownloadResponse> {
    try {
      const response = await this.client.post<DownloadResponse>(
        "/download/video",
        {
          url,
          quality,
          extension,
          source: "WEB",
          lang,
        }
      );
      return response.data;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  async downloadAudio(
    url: string,
    quality: string,
    extension: string,
    lang?: string
  ): Promise<DownloadResponse> {
    try {
      const response = await this.client.post<DownloadResponse>(
        "/download/audio",
        {
          url,
          quality,
          extension,
          source: "WEB",
          lang,
        }
      );
      return response.data;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  // Субтитры готовятся за несколько секунд, поэтому без отслеживания хода:
  // ответ — сразу имя файла для downloadFile.
  async downloadSubtitles(url: string, lang: string, title: string): Promise<{ fileName: string }> {
    try {
      const response = await this.client.post<{ fileName: string }>("/download/subtitles", {
        url,
        lang,
        title,
        source: "WEB",
      });
      return response.data;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  subscribeToProgress(
    downloadId: string,
    callbacks: ProgressCallbacks
  ): () => void {
    const eventSource = new EventSource(
      `${process.env.NEXT_PUBLIC_API_URL}/download/${downloadId}/progress`,
      { withCredentials: true }
    );

    if (callbacks.onInit) {
      callbacks.onInit(eventSource);
    }

    eventSource.onmessage = (event) => {
      const data = JSON.parse(event.data);

      if (data.type === "progress") {
        callbacks.onProgress(data.data);
      } else if (data.type === "complete") {
        callbacks.onComplete(data.data);
      } else if (data.type === "error") {
        callbacks.onError(data.message);
      }
    };

    eventSource.onerror = () => {
      callbacks.onError("Connection error");
      eventSource.close();
    };

    return () => {
      eventSource.close();
    };
  }

  async getDownloadStatus(downloadId: number) {
    try {
      const response = await this.client.get(`/download/${downloadId}/status`);
      return response.data;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  async getQuota(telegramId: string): Promise<{
    unlimited: boolean;
    used: number;
    limit: number;
    remaining: number;
  }> {
    try {
      const response = await this.client.get("/download/quota", {
        params: { telegramId },
      });
      return response.data;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  // Файлы поста и порядковый номер скачивания («Скачивание №8 097»). У
  // обычного скачивания список либо пуст, либо содержит одну запись — тогда
  // сайт ведёт себя как раньше. Несколько записей — карусель. Ждём недолго:
  // от ответа зависят «готово» и сохранение файла.
  async getDownloadResult(downloadId: string): Promise<{ items: DownloadItem[]; number: number | null }> {
    try {
      const response = await this.client.get(`/download/${downloadId}/status`, { timeout: 5000 });
      const number = response.data?.number;
      return { items: response.data?.items ?? [], number: Number.isInteger(number) && number > 0 ? number : null };
    } catch {
      // Список файлов и номер — украшение, а не условие работы: если они не
      // пришли, основной файл уже скачан обычным путём, и ронять экран из-за
      // этого нельзя.
      return { items: [], number: null };
    }
  }

  private handleError(error: unknown): ApiError {
    if (error && typeof error === "object" && "statusCode" in error) {
      return error as ApiError;
    }
    return {
      message: "An unexpected error occurred",
      statusCode: 500,
    };
  }
}

export const api = new ApiClient();
export default ApiClient;
