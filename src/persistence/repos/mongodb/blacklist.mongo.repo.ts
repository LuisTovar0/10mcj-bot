import { Service } from "typedi";

import IBlacklistRepo from "../interfaces/i-blacklist.repo";
import ListMongoRepo from "./general/list.mongo.repo";

@Service()
export default class BlacklistMongoRepo extends ListMongoRepo implements IBlacklistRepo {

  constructor() {
    super('telegram-blacklist');
  }

}
