import { ActivityType } from 'discord-api-types/v10';
import { Client as DiscordClient, type SetActivity } from '@xhayper/discord-rpc';
import type { TranslationService } from './translationService';
import { normalizeTrackInfo } from '../utils/trackParser';
import { genreKeys, normalizeTag, trackMatchesGenre } from './wave';
import { openPageUrl, publicTrackPath } from './openLink';
import type { TrackInfo, TrackMeta } from '../types';

interface Settings {
    get(key: string, fallback?: unknown): unknown;
}
export const PRESENCE_INTERVAL_MS = 5000;
// Расхождение начала трека меньше этого считается дрожанием секунд, больше значит перемотку или паузу
const START_DRIFT_MS = 2000;
const RPC_CONNECT_MS = 10000;
const RPC_UPDATE_MS = 5000;
const RPC_CLOSE_MS = 1000;
const RPC_IDLE_MS = 30000;
export const GITHUB_REPOSITORY_URL = 'https://github.com/zxczxczxczxczxczxc1111/soundcloud-desktop';
export const GITHUB_ICON_URL = 'https://github.githubassets.com/images/modules/logos_page/GitHub-Mark.png';
/** Ассет приложения Discord: логотип вместо обложки, когда картинки нет */
export const LOGO_ASSET = 'soundcloud-logo';

/** Строки карточки по умолчанию; пустая строка в настройке значит «строку не показывать» */
export const TEMPLATE_DEFAULTS = { discordLine1: '{track}', discordLine2: '{artist}', discordCoverText: '' } as const;
export type TemplateKey = keyof typeof TEMPLATE_DEFAULTS;

/** Что увидит Discord: для предпросмотра в F1 */
export interface PresenceCard {
    details: string;
    state: string;
    largeText: string;
    /** Адрес картинки или ключ ассета приложения */
    image: string;
    /** Текст после «Listening to» под ником */
    statusLine: string;
}
/** Почему карточки нет: выключено, пауза, инкогнито или артист либо жанр в стоп-списке */
export type PresenceHidden = 'off' | 'idle' | 'incognito' | 'artist' | 'genre';
export interface PresencePreview {
    card: PresenceCard | null;
    hidden: PresenceHidden | null;
}

function seconds(value: string): number {
    const parts = value.trim().replace(/^-/, '').split(':').map(Number);
    if (parts.some((part) => !Number.isFinite(part) || part < 0)) return 0;
    return parts.reduce((total, part) => total * 60 + part, 0) * (value.trim().startsWith('-') ? -1 : 1);
}
// Discord принимает строки от 2 до 128 символов; короче строка не отправляется вовсе
function label(value: string): string | undefined {
    const chars = Array.from(value.trim());
    if (!chars.length) return undefined;
    return (chars.length > 128 ? chars.slice(0, 125).join('') + '...' : chars.join('')).padEnd(2, ' ');
}
// Ссылки для кликабельных полей: только страницы SoundCloud.
function soundcloudLink(value: string): string | undefined {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && (url.hostname === 'soundcloud.com' || url.hostname.endsWith('.soundcloud.com'))
            ? url.toString()
            : undefined;
    } catch {
        return undefined;
    }
}
function sameTrack(a: string, b: string): boolean {
    const key = (value: string): string => value.split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase();
    return !!a && !!b && key(a) === key(b);
}

// Формы: 1 прослушивание, 2 прослушивания, 5 прослушиваний
function pluralIndex(count: number): number {
    const tail = Math.abs(count) % 100;
    const last = tail % 10;
    if (tail > 10 && tail < 20) return 2;
    if (last === 1) return 0;
    return last > 1 && last < 5 ? 1 : 2;
}
const COUNT_WORDS = {
    ru: { plays: ['прослушивание', 'прослушивания', 'прослушиваний'], likes: ['лайк', 'лайка', 'лайков'] },
    en: { plays: ['play', 'plays', 'plays'], likes: ['like', 'likes', 'likes'] },
};
/** Число со словом: «120,8 тыс. прослушиваний», «21 лайк», «1.2M plays». Ноль значит «неизвестно», и строка пустая */
export function formatCount(value: number, kind: 'plays' | 'likes', language: 'ru' | 'en'): string {
    if (!Number.isFinite(value) || value <= 0) return '';
    const words = COUNT_WORDS[language][kind];
    const count = Math.floor(value);
    if (count < 1000) return count + ' ' + (language === 'ru' ? words[pluralIndex(count)] : words[count === 1 ? 0 : 1]);
    const short = new Intl.NumberFormat(language === 'ru' ? 'ru-RU' : 'en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(count);
    return short + ' ' + words[2];
}

// Разделители, которые остаются висеть, когда поле шаблона пустое: «{artist} · {genre}» без жанра
const SEPARATORS = '·•|/,:\\-\\u2013\\u2014';
/** Подставляет поля и убирает следы пустых: висящие и сдвоенные разделители, пустые скобки */
export function renderTemplate(template: string, values: Record<string, string>): string {
    return template
        .replace(/\{(\w+)\}/g, (all, name: string) => (Object.prototype.hasOwnProperty.call(values, name) ? values[name] : all))
        .replace(/\(\s*\)|\[\s*\]/g, '')
        .replace(new RegExp('\\s*([' + SEPARATORS + '])(\\s*[' + SEPARATORS + '])+\\s*', 'g'), ' $1 ')
        .replace(new RegExp('^[\\s' + SEPARATORS + ']+|[\\s' + SEPARATORS + ']+$', 'g'), '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Стоп-лист из строки настроек: через запятую, точку с запятой или с новой строки */
export function parseList(value: unknown): string[] {
    if (typeof value !== 'string') return [];
    return [...new Set(value.split(/[,;\n]+/).map((item) => item.trim()).filter(Boolean))].slice(0, 200);
}

interface PresenceConnection {
    rpc: DiscordClient;
    abort: AbortController;
    sent: boolean;
    payload?: string;
}

function rpcIsConnected(rpc: DiscordClient): boolean {
    return rpc.isConnected && rpc.transport.isOpen !== false;
}

function stopSdkTimer(timer: unknown): void {
    if (typeof timer === 'object' && timer !== null && 'hasRef' in timer && typeof timer.hasRef === 'function' &&
        Symbol.dispose in timer) {
        const dispose = timer[Symbol.dispose];
        if (typeof dispose === 'function') dispose.call(timer);
    }
}

function stopClosedIpcTimers({ transport }: DiscordClient): void {
    if (transport.isOpen !== false) return;
    // В discord-rpc 1.5.1 закрытие уже потерянного сокета пропускает остановку этих двух таймеров.
    if ('heartbeatTimer' in transport) stopSdkTimer(transport.heartbeatTimer);
    if ('timeoutTimer' in transport) stopSdkTimer(transport.timeoutTimer);
}

async function waitForRpc<T>(request: Promise<T>, delay: number, signal?: AbortSignal): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
        return await Promise.race([
            request,
            new Promise<never>((_, reject) => {
                abort = () => reject(new Error('Discord RPC отменён'));
                if (signal?.aborted) {
                    abort();
                    return;
                }
                signal?.addEventListener('abort', abort, { once: true });
                timer = setTimeout(() => reject(new Error('Discord RPC не ответил вовремя')), delay);
                timer.unref?.();
            }),
        ]);
    } finally {
        clearTimeout(timer);
        if (abort) signal?.removeEventListener('abort', abort);
    }
}

export class PresenceService {
    private connection: PresenceConnection | null = null;
    private latest: { track: TrackInfo; observedAt: number } | null = null;
    private meta: TrackMeta | null = null;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private idleTimer: ReturnType<typeof setTimeout> | null = null;
    private running: Promise<void> | null = null;
    private retiring: { reuse: boolean; done: Promise<void> } | null = null;
    private disposed = false;
    private revision = 0;
    private lastSentAt = -Infinity;
    // Начало текущего трека, уже показанное в карточке
    private started: { url: string; at: number } | null = null;
    private retryMs = 2000;
    private displaySCSmallIcon: boolean;
    private displayButtons: boolean;
    private statusDisplayType: number;

    constructor(
        private store: Settings,
        private translationService: Pick<TranslationService, 'translate'>,
    ) {
        this.displaySCSmallIcon = store.get('displaySCSmallIcon', false) === true;
        this.displayButtons = store.get('displayButtons', false) === true;
        this.statusDisplayType = Number(store.get('statusDisplayType', 1));
    }
    public async updatePresence(track: TrackInfo, meta?: TrackMeta | null): Promise<void> {
        if (this.disposed) return;
        this.latest = { track: { ...track }, observedAt: Date.now() };
        if (meta !== undefined) this.meta = meta ? { ...meta } : null;
        this.revision++;
        await this.reconcile();
    }
    /** Жанр, счётчики и волна текущего трека со страницы: приходят отдельно от TrackInfo */
    public updateMeta(meta: TrackMeta): void {
        if (this.disposed) return;
        if (this.meta && Object.entries(meta).every(([key, value]) => this.meta?.[key as keyof TrackMeta] === value)) return;
        this.meta = { ...meta };
        this.refresh();
    }
    /** Настройки карточки поменялись (шаблоны, инкогнито, стоп-листы): пересобрать и отправить */
    public refresh(): void {
        this.revision++;
        void this.reconcile();
    }
    private schedule(delay: number): void {
        if (this.disposed || this.timer) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.reconcile();
        }, delay);
        this.timer.unref?.();
    }
    private stopTimer(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }
    private scheduleIdleClose(connection: PresenceConnection): void {
        if (this.idleTimer) return;
        this.idleTimer = setTimeout(() => {
            this.idleTimer = null;
            if (this.connection === connection && !this.activity()) void this.retire();
        }, RPC_IDLE_MS);
        this.idleTimer.unref?.();
    }
    private stopIdleTimer(): void {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = null;
    }
    private smallBadge(): Pick<SetActivity, 'smallImageKey' | 'smallImageText' | 'smallImageUrl'> {
        if (this.store.get('displayGithubLink', true) === true) {
            return { smallImageKey: GITHUB_ICON_URL, smallImageText: this.translationService.translate('githubBadge'), smallImageUrl: GITHUB_REPOSITORY_URL };
        }
        return { smallImageKey: this.displaySCSmallIcon ? LOGO_ASSET : undefined, smallImageText: this.displaySCSmallIcon ? 'SoundCloud' : undefined };
    }
    private language(): 'ru' | 'en' {
        return this.store.get('siteLanguage', 'ru') === 'en' ? 'en' : 'ru';
    }
    private template(key: TemplateKey): string {
        const value = this.store.get(key, TEMPLATE_DEFAULTS[key]);
        return typeof value === 'string' ? value : TEMPLATE_DEFAULTS[key];
    }
    // Обложка трека; у трека без неё сайт сам ставит аватар артиста. Серая заглушка SoundCloud картинкой не считается
    private image(track: TrackInfo, meta: TrackMeta | null): string {
        const real = (url: string | undefined): url is string => !!url && !/\/images\/default_avatar/.test(url);
        if (real(track.artwork)) return track.artwork.replace('50x50.', '500x500.');
        const fallback = meta?.artwork || meta?.avatar;
        if (real(fallback)) return fallback.replace(/-large\.(jpg|png)/, '-t500x500.$1');
        return LOGO_ASSET;
    }
    private hiddenBy(track: TrackInfo, artist: string, meta: TrackMeta | null): PresenceHidden | null {
        const artists = new Set(parseList(this.store.get('discordHiddenArtists', '')).map(normalizeTag).filter(Boolean));
        const names = [track.author, artist, meta?.artist ?? ''].map(normalizeTag).filter(Boolean);
        if (names.some((name) => artists.has(name))) return 'artist';
        const genres = parseList(this.store.get('discordHiddenGenres', ''));
        if (meta && genres.some((genre) => trackMatchesGenre({ id: meta.id, genre: meta.genre, tag_list: meta.tags }, genreKeys(genre)))) return 'genre';
        return null;
    }
    private evaluate(): { activity: SetActivity | null; reuse?: boolean } & PresencePreview {
        if (this.store.get('discordRichPresence') !== true) return { activity: null, card: null, hidden: 'off' };
        if (this.store.get('discordIncognito', false) === true) return { activity: null, card: null, hidden: 'incognito' };
        const latest = this.latest;
        if (!latest || !latest.track.title || !latest.track.author) return { activity: null, card: null, hidden: 'idle' };
        const { track, observedAt } = latest;
        const elapsed = Math.max(0, seconds(track.elapsed));
        const rawDuration = seconds(track.duration);
        const duration = rawDuration < 0 ? elapsed - rawDuration : rawDuration;
        const normalized = normalizeTrackInfo(track.title, track.author, this.store.get('trackParserEnabled', true) === true);
        // Сведения со страницы годятся, только если они про этот же трек
        const meta = this.meta && sameTrack(this.meta.url, track.url) ? this.meta : null;
        const hidden = this.hiddenBy(track, normalized.artist, meta);
        // На паузе карточка исчезает, но здоровое соединение можно оставить на короткое время.
        if (!track.isPlaying || duration <= 0) return { activity: null, card: null, hidden: 'idle', reuse: !!track.url && !hidden };
        if (hidden) return { activity: null, card: null, hidden };
        const language = this.language();
        const values: Record<string, string> = {
            track: normalized.track,
            artist: normalized.artist,
            genre: meta?.genre ?? '',
            wave: meta?.wave ?? '',
            plays: formatCount(meta?.plays ?? 0, 'plays', language),
            likes: formatCount(meta?.likes ?? 0, 'likes', language),
        };
        const card: PresenceCard = {
            details: renderTemplate(this.template('discordLine1'), values),
            state: renderTemplate(this.template('discordLine2'), values),
            largeText: renderTemplate(this.template('discordCoverText'), values),
            image: this.image(track, meta),
            statusLine: '',
        };
        const details = label(card.details);
        const state = label(card.state);
        card.statusLine = (this.statusDisplayType === 1 ? state : this.statusDisplayType === 2 ? details : undefined)?.trim() || 'SoundCloud';
        // Прошедшее время приходит целыми секундами в случайный момент секунды, и начало трека каждый раз
        // сдвигается на доли секунды. Без привязки карточка отличалась бы всегда и уходила в Discord каждые 5 с
        let startTimestamp = observedAt - elapsed * 1000;
        if (this.started?.url === track.url && Math.abs(this.started.at - startTimestamp) < START_DRIFT_MS) startTimestamp = this.started.at;
        else this.started = { url: track.url, at: startTimestamp };
        // Приватный трек: его адрес с секретной ссылкой не уходит ни в кнопку, ни в ссылки карточки
        const trackUrl = publicTrackPath(track.url) ? soundcloudLink(track.url) : undefined;
        const openUrl = openPageUrl(track.url);
        const activity: SetActivity = {
            type: ActivityType.Listening,
            // Заголовок карточки всегда «Listening to SoundCloud», строку под ником выбирает statusDisplayType.
            name: 'SoundCloud',
            details,
            detailsUrl: details ? trackUrl : undefined,
            state,
            stateUrl: state ? soundcloudLink(track.artistUrl) : undefined,
            largeImageKey: card.image,
            largeImageText: label(card.largeText),
            largeImageUrl: trackUrl,
            startTimestamp,
            endTimestamp: startTimestamp + duration * 1000,
            ...this.smallBadge(),
            statusDisplayType: this.statusDisplayType,
            // Кнопка ведёт на страницу-переходник: у кого есть клиент, трек откроется в нём, у остальных на soundcloud.com
            buttons:
                this.displayButtons && openUrl
                    ? [{ label: this.translationService.translate('listenOnSoundcloud'), url: openUrl }]
                    : undefined,
        };
        return { activity, card, hidden: null };
    }
    private activity(): SetActivity | null {
        return this.evaluate().activity;
    }
    /** Карточка, какой её сейчас видит Discord, или причина, почему её нет */
    public preview(): PresencePreview {
        const { card, hidden } = this.evaluate();
        return { card, hidden };
    }
    private async reconcile(): Promise<void> {
        if (this.disposed) return;
        const { activity, reuse } = this.evaluate();
        if (!activity) {
            this.started = null;
            this.stopTimer();
            await this.retire(reuse);
            return;
        }
        this.stopIdleTimer();
        if (this.timer || this.retiring) return;
        if (this.running) return this.running;
        const delay = this.lastSentAt + PRESENCE_INTERVAL_MS - Date.now();
        if (delay > 0) {
            this.schedule(delay);
            return;
        }
        const revision = this.revision;
        this.running = this.send();
        try {
            await this.running;
        } finally {
            this.running = null;
            if (revision !== this.revision && !this.retiring && this.activity()) this.schedule(0);
        }
    }
    private retry(): void {
        this.schedule(this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, 30000);
    }
    private openConnection(): PresenceConnection {
        const rpc = new DiscordClient({ clientId: '1552246011626389554' });
        const connection: PresenceConnection = { rpc, abort: new AbortController(), sent: false };
        rpc.transport.on('open', () => {
            if (this.connection === connection) return;
            // IPC.connect ещё может открыть сокет после отмены login. Даём ему установить таймеры, затем закрываем их вместе с сокетом.
            queueMicrotask(() => { void this.destroy(rpc); });
        });
        rpc.on('disconnected', () => {
            stopClosedIpcTimers(rpc);
            if (this.connection !== connection || this.disposed) return;
            this.connection = null;
            this.stopIdleTimer();
            connection.abort.abort();
            if (this.activity()) this.retry();
        });
        this.connection = connection;
        return connection;
    }
    private async send(): Promise<void> {
        let connection = this.connection;
        // При закрытии сокета Discord SDK может не послать disconnected. Такой клиент нельзя повторно подключить.
        if (connection && !this.isConnected()) {
            await this.retire();
            return;
        }
        try {
            if (!connection) {
                connection = this.openConnection();
                await waitForRpc(connection.rpc.login(), RPC_CONNECT_MS, connection.abort.signal);
            }
            const { rpc, abort } = connection;
            if (this.disposed || this.connection !== connection) return;
            const activity = this.activity();
            if (!activity) {
                await this.retire();
                return;
            }
            const payload = JSON.stringify(activity);
            if (payload === connection.payload) return;
            if (!this.isConnected() || !rpc.user) throw new Error('Соединение с Discord недоступно');
            // Считаем попытку отправки, даже если Discord не подтвердит её.
            this.lastSentAt = Date.now();
            connection.sent = true;
            connection.payload = undefined;
            await waitForRpc(rpc.user.setActivity(activity), RPC_UPDATE_MS, abort.signal);
            if (this.connection !== connection || this.disposed) return;
            connection.payload = payload;
            this.retryMs = 2000;
        } catch (error) {
            if (this.disposed || this.connection !== connection) return;
            console.error('Discord: не удалось обновить активность:', error);
            if (this.activity()) this.retry();
            await this.retire();
        }
    }
    private retire(reuse = false): Promise<void> {
        if (this.retiring) {
            if (!reuse) this.retiring.reuse = false;
            return this.retiring.done;
        }
        const connection = this.connection;
        if (!connection) return Promise.resolve();
        const keep = reuse && rpcIsConnected(connection.rpc) && (connection.payload !== undefined || (!connection.sent && !this.running));
        if (keep && !connection.sent) {
            this.scheduleIdleClose(connection);
            return Promise.resolve();
        }
        this.stopIdleTimer();
        this.connection = null;
        if (!keep) connection.abort.abort();
        // Очистка идёт за уже отправленной активностью по тому же IPC, даже если её ответ ещё не пришёл.
        const retiring = {
            reuse: keep,
            done: (async () => {
                try {
                    const { rpc } = connection;
                    const cleared = await this.clearConnection(connection);
                    if (cleared && this.retiring?.reuse && rpcIsConnected(rpc)) {
                        connection.sent = false;
                        connection.payload = undefined;
                        this.connection = connection;
                        if (!this.activity()) this.scheduleIdleClose(connection);
                        return;
                    }
                    connection.abort.abort();
                    await this.destroy(rpc);
                } finally {
                    this.retiring = null;
                    if (!this.disposed && this.activity()) this.schedule(0);
                }
            })(),
        };
        this.retiring = retiring;
        return retiring.done;
    }
    private async clearConnection({ rpc, sent }: PresenceConnection): Promise<boolean> {
        if (sent && rpcIsConnected(rpc) && rpc.user) {
            try {
                await waitForRpc(rpc.user.clearActivity(), RPC_CLOSE_MS);
                return true;
            } catch (error) {
                console.warn('Discord: не подтвердил очистку активности:', error);
            }
        }
        return false;
    }
    private async destroy(rpc: DiscordClient): Promise<void> {
        try {
            await waitForRpc(rpc.destroy(), RPC_CLOSE_MS);
        } catch (error) {
            console.warn('Discord: не удалось закрыть соединение:', error);
        } finally {
            stopClosedIpcTimers(rpc);
            const client: object = rpc;
            // Если IPC закрылся без события, штатный обработчик SDK завершит зависшие запросы и остановит их таймеры.
            if (rpc.transport.isOpen === false && 'nonceMap' in client && client.nonceMap instanceof Map && client.nonceMap.size > 0) {
                rpc.transport.emit('close', 'Closed by Discord');
            }
        }
    }
    public updateDisplaySettings(smallIcon: boolean, buttons?: boolean): void {
        this.displaySCSmallIcon = smallIcon;
        if (buttons !== undefined) this.displayButtons = buttons;
        this.refresh();
    }
    public setStatusDisplayType(value: number): void {
        this.statusDisplayType = value;
        this.refresh();
    }
    public isConnected(): boolean {
        const rpc = this.connection?.rpc;
        return !!rpc && rpcIsConnected(rpc);
    }
    public clearActivity(): void {
        this.latest = null;
        this.refresh();
    }
    public async dispose(): Promise<void> {
        this.disposed = true;
        this.stopTimer();
        await this.retire();
    }
}
