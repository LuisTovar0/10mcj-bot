export interface Choice {
  id: string;
  name: string;
}

export interface Meditation {
  id: string;
  date: string;
  title: string;
  author: string;
}

export type MeditationCheck = boolean | null;

export interface MeditationAssets {
  image: MeditationCheck;
  audio: MeditationCheck;
}

export interface PodcastVerification {
  codeLength: number;
  expiresAt: number;
}

export interface MeditationLookup extends Meditation {
  status: MeditationAssets & { youtube: MeditationCheck; podcast: MeditationCheck };
  podcastVerification?: PodcastVerification;
  podcastNotice?: string;
}

export const meditationCheckLabels = {
  image: 'Imagem', audio: 'Áudio', youtube: 'YouTube', podcast: 'Podcast',
} as const;

export function meditationStatusLabels(podcast: string = meditationCheckLabels.podcast) {
  return Object.entries({ ...meditationCheckLabels, podcast }) as [ keyof MeditationLookup['status'], string ][];
}

export function meditationCheckIcon(value: MeditationCheck | undefined) {
  return value == null ? '❔' : value ? '✅' : '❌';
}

const lisbon = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function lisbonDay(now = new Date(), daysAhead = 0): string {
  const day = new Date(lisbon.format(now) + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() + daysAhead);
  return day.toISOString().slice(0, 10);
}

export function displayDate(iso: string): string {
  return iso.split('-').reverse().join('/');
}

export function parseDate(value: string): string | undefined {
  if (!/^\d{2}\/\d{2}\/\d{4}$/.test(value)) return;
  const iso = value.split('/').reverse().join('-');
  const date = new Date(iso + 'T00:00:00Z');
  if (Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso + 'T')) return iso;
}

const notices = {
  unavailable: 'Não consegui consultar as meditações. Tenta novamente mais tarde.',
  missing: 'Não encontrei uma meditação nessa data.',
  ambiguous: 'Há várias meditações nessa data. Verifica a data no site.',
  audio: 'Esta meditação não tem áudio disponível.',
  changed: 'O formulário mudou. Abre novamente a tarefa para rever os dados.',
  duplicate: 'Já existe uma meditação para essa data. Escolhe outra data.',
  uncertain: 'Não consegui confirmar a gravação. Verifica a data no site antes de tentares novamente.',
  rejected: 'O site recusou os dados da meditação. Revê os campos e tenta novamente.',
  tags: 'Não consegui obter uma seleção válida de etiquetas.',
  busy: 'Já está a decorrer uma transcrição. Tenta novamente quando terminar.',
  transcript: 'O serviço de transcrição não conseguiu concluir a tarefa. Tenta novamente mais tarde.',
  transcriptUnavailable: 'A transcrição não está configurada no servidor. Contacta o administrador.',
  transcriptEmpty: 'Não foi possível reconhecer fala no áudio. Verifica o ficheiro e o volume da voz.',
  transcriptTooLong: 'O áudio é demasiado longo para transcrever. Escolhe um ficheiro mais curto.',
  transcriptInterrupted: 'O servidor interrompeu a transcrição. Aguarda que as outras tarefas terminem e tenta novamente.',
  transcriptTimeout: 'A transcrição excedeu o tempo disponível. Tenta novamente com um áudio mais curto.',
  emojis: 'Não consegui gerar emojis válidos.',
  media: 'Não consegui processar o ficheiro de áudio.',
  audioSize: 'O áudio convertido para MP3 excede 20 MB.',
};

export class MeditationError extends Error {
  constructor(readonly kind: keyof typeof notices) {
    super(notices[kind]);
  }
}
