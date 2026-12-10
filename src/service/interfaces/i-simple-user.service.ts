import SimpleUser, { SimpleUserProps, ThumbnailBackground } from "../../domain/simple-user";
import type { ThumbnailStyle } from "../../domain/thumbnail-style";

export default interface ISimpleUserService {

  addUser(props: SimpleUserProps): Promise<SimpleUser>;

  getUserByDomainId(id: string): Promise<SimpleUser>;

  getUserById(id: number): Promise<SimpleUser>;

  getByUsername(username: string): Promise<SimpleUser>;

  saveThumbnailPreferences(chatId: number, background: ThumbnailBackground, style?: ThumbnailStyle, uploaded?: Buffer): Promise<void>;

  uploadedBackground(id: number, hash: string): Promise<Buffer | undefined>;

}
