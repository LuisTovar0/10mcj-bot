import type { RegisterCommand } from "../bot-commands";
import type { PrivateChatUpdate } from "../telegram-user-id";

export default interface IListsService {

  registerCommands(registerCommand: RegisterCommand): void;

  admission(userId: number): Promise<'allowed' | 'blocked' | 'development'>;

  isAdmin(msg: PrivateChatUpdate): boolean;

  canEdit(msg: PrivateChatUpdate): Promise<boolean>;

  ensureEditor(msg: PrivateChatUpdate, activeWorkflow?: boolean): Promise<void>;

}
