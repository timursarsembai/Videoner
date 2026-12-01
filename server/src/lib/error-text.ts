import { scrubCookieLines } from './user-cookies';

// Текст ошибки для журнала дашборда (Download.errorMessage, LinkFailure.message):
// без строк из файла кук (ошибка с подключённым входом человека может их
// процитировать), без ссылок — в них бывают логин и пароль прокси и подписи
// CDN, сама ссылка поста хранится отдельно, — в одну строку и коротко.
export function errorText(raw: unknown, max = 500): string {
  const message = raw instanceof Error ? raw.message : String(raw ?? '');
  return errorFirst(scrubCookieLines(message))
    // Обёртка нашего же кода, к причине ничего не добавляет.
    .replace(/^Failed to run yt-dlp command:\s*/i, '')
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// Строки ERROR — вперёд: yt-dlp часто начинает с длинных WARNING (например,
// «куки YouTube больше не действуют»), и обрезка до 500 знаков оставляла в
// журнале одно предупреждение без самой ошибки — антибот YouTube 01.12.2026
// выглядел как жалоба на куки.
function errorFirst(text: string): string {
  const lines = text.split(/\r?\n/);
  const errors = lines.filter((l) => /\bERROR\b/.test(l));
  if (!errors.length || errors.length === lines.length) return text;
  return [...errors, ...lines.filter((l) => !/\bERROR\b/.test(l))].join('\n');
}
