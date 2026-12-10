import { Inject, Service } from "typedi";

import config from "../config";
import SimpleUser, { SimpleUserProps, ThumbnailBackground } from "../domain/simple-user";
import type { ThumbnailStyle } from "../domain/thumbnail-style";
import * as mapper from '../mappers/simple-user.mapper';
import ISimpleUserRepo from "../persistence/repos/interfaces/i-simple-user.repo";
import ISimpleUserService from "./interfaces/i-simple-user.service";

export class SimpleUserNotFoundError extends Error {}

@Service()
export default class SimpleUserService implements ISimpleUserService {

  constructor(
      @Inject(config.deps.repo.simpleUser.name) private repo: ISimpleUserRepo,
  ) {
  }

  async addUser(props: SimpleUserProps): Promise<SimpleUser> {
    try {
      await this.getUserById(props.id);
    } catch (e) {
      // if user doesn't exist
      const user = new SimpleUser(props);
      const dataModel = mapper.domainToDataModel(user);
      const persistedDataModel = await this.repo.save(dataModel);
      if (!persistedDataModel) throw new Error(`Could not save user.`);
      return mapper.dataModelToDomain(persistedDataModel);
    }
    throw new Error(`User ${ props.id }@${ props.username } has been added already.`);
  }

  async getUserByDomainId(domainId: string): Promise<SimpleUser> {
    const dataModel = await this.repo.getByDomainId(domainId);
    if (!dataModel)
      throw new Error(`User with domain ID ${ domainId } doesn't exist.`);
    else
      return mapper.dataModelToDomain(dataModel);
  }

  async getUserById(id: number): Promise<SimpleUser> {
    const dataModel = await this.repo.getById(id);
    if (!dataModel)
      throw new SimpleUserNotFoundError(`User with ID ${ id } doesn't exist.`);
    else
      return mapper.dataModelToDomain(dataModel);
  }

  async getByUsername(username: string) {
    const dataModel = await this.repo.getByUsername(username);
    if (!dataModel)
      throw new Error(`User with username ${ username } doesn't exist.`);
    else
      return mapper.dataModelToDomain(dataModel);
  }

  async saveThumbnailPreferences(chatId: number, background: ThumbnailBackground, style?: ThumbnailStyle, uploaded?: Buffer): Promise<void> {
    await this.repo.saveThumbnailPreferences(chatId, background, style, uploaded);
  }

  uploadedBackground(id: number, hash: string): Promise<Buffer | undefined> {
    return this.repo.uploadedBackground(id, hash);
  }

}
