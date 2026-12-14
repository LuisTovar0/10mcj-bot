import type { Handler } from "./types/botgram";
import type { messageCommand } from "./types/model";

type Role = 'visitor' | 'editor' | 'admin';
type CommandMetadata = {
  description: string;
  role?: Exclude<Role, 'visitor'>;
  args?: string;
  aliases?: readonly string[];
  requires?: 'aiEnabled' | 'nonProduction';
};

const meditationCommands = {
  pt_testar: { description: 'Pré-visualiza uma meditação.' },
  pt_enviar: { description: 'Publica uma meditação no canal.', role: 'editor' },
  pt_meditacoes: { description: 'Gere as meditações do site.', role: 'editor' },
  pt_med_list: { description: 'Lista as meditações por publicar.', role: 'editor' },
  pt_med_get: { description: 'Obtém uma meditação por data.', role: 'editor' },
  pt_med_suggest: { description: 'Sugere etiquetas para uma meditação.', role: 'editor' },
  pt_med_emojis: { description: 'Sugere emojis para uma meditação com IA.', role: 'editor' },
  pt_med_image: { description: 'Altera a imagem de uma meditação.', role: 'editor' },
  pt_med_publish: { description: 'Prepara a publicação no site.', role: 'editor' },
  pt_med_tomorrow: { description: 'Obtém a meditação de amanhã.', role: 'editor' },
  pt_med_previous: { description: 'Mostra a página anterior das meditações.', role: 'editor' },
  pt_med_next: { description: 'Mostra a página seguinte das meditações.', role: 'editor' },
  pt_med_confirm: { description: 'Confirma a alteração ou publicação revista.', role: 'editor' },
} as const satisfies Record<string, CommandMetadata>;

export const botCommands = {
  pt: { description: 'Mostra os comandos disponíveis para ti.' },
  pt_menu: { description: 'Abre o menu interativo.' },
  start: { description: 'Mostra as boas-vindas e abre o menu.' },
  pt_info: { description: 'Abre o guia do bot.' },
  cancel: { description: 'Cancela a tarefa em curso.' },
  ...meditationCommands,
  pt_img_ai: {
    description: 'Cria uma capa para YouTube com IA.', args: '[título]', role: 'editor', requires: 'aiEnabled',
  },
  pt_video: { description: 'Cria um vídeo a partir de um áudio e uma foto.', role: 'editor' },
  mystatus: { description: 'Mostra o estado da tarefa em curso.' },
  en: { description: 'Seleção de idioma ainda por implementar.', aliases: [ 'fr', 'es', 'de' ] },
  debug: { description: 'Executa o comando de diagnóstico.', requires: 'nonProduction' },
  report: { description: 'Mostra a atividade da última semana.', role: 'admin' },
  whitelist_add: { description: 'Concede acesso de editor.', args: '<ID do Telegram>', role: 'admin' },
  whitelist_rm: { description: 'Retira acesso de editor.', args: '<ID do Telegram>', role: 'admin' },
  whitelist_all: { description: 'Mostra os IDs dos editores aprovados.', role: 'admin' },
  blacklist_add: { description: 'Bloqueia um utilizador.', args: '<ID do Telegram>', role: 'admin' },
  blacklist_rm: { description: 'Desbloqueia um utilizador.', args: '<ID do Telegram>', role: 'admin' },
  blacklist_all: { description: 'Mostra os IDs bloqueados.', role: 'admin' },
} as const satisfies Record<string, CommandMetadata>;

const languagePrefixes = [ 'pt', 'en', ...botCommands.en.aliases ].map(language => `${ language }_`);

export type CommandName = keyof typeof botCommands;
export type RegisterCommand = (name: CommandName, handler: Handler<messageCommand>) => void;

export function isCommandName(action: string): action is CommandName {
  return Object.hasOwn(botCommands, action);
}

export function commandList(registered: ReadonlySet<CommandName>, role: Role,
                            features: Record<NonNullable<CommandMetadata['requires']>, boolean>): string {
  const lines = [ 'Comandos disponíveis' ];
  for (const [ name, metadata ] of Object.entries<CommandMetadata>(botCommands)) {
    if (!isCommandName(name) || !registered.has(name)) continue;
    const { description, role: requiredRole, args, aliases, requires } = metadata;
    if (requiredRole && role !== requiredRole && role !== 'admin') continue;
    if (requires && !features[requires]) continue;
    const names = [ name, ...(aliases ?? []) ]
        .filter(command => command === 'pt_menu' || Object.hasOwn(meditationCommands, command)
            || !languagePrefixes.some(prefix => command.startsWith(prefix)))
        .map(command => `/${ command }`);
    if (!names.length) continue;
    lines.push(`${ names.join(', ') }${ args ? ` ${ args }` : '' } — ${ description }`);
  }
  return lines.join('\n');
}
