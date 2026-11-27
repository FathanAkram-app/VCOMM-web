import { IStorage } from '../storage';
import { User } from '@shared/schema';

/** Presence of a user from another site (null for local users). */
export type RemotePresenceProvider = (user: User) => { status: 'online' | 'offline'; siteStatus: string } | null;

/** User as returned to clients: never includes the password hash. */
export type PublicUser = Omit<User, 'password'> & { siteStatus?: string };

export class UsersService {
  private getRemotePresence?: RemotePresenceProvider;

  constructor(
    private storage: IStorage,
    private getClients?: () => Map<number, Map<string, any>>
  ) { }

  setClientsProvider(getClients: () => Map<number, Map<string, any>>) {
    this.getClients = getClients;
  }

  setRemotePresenceProvider(provider: RemotePresenceProvider) {
    this.getRemotePresence = provider;
  }

  async getAllUsers(): Promise<PublicUser[]> {
    const users = await this.storage.getAllUsers();
    return users.map(user => {
      const { password: _password, ...publicUser } = this.enrichUserWithStatus(user);
      return publicUser;
    });
  }

  async getUserById(userId: number): Promise<User | undefined> {
    const user = await this.storage.getUser(userId);
    return user ? this.enrichUserWithStatus(user) : undefined;
  }

  private enrichUserWithStatus(user: User): User & { siteStatus?: string } {
    const remote = this.getRemotePresence?.(user);
    if (remote) return { ...user, status: remote.status, siteStatus: remote.siteStatus };

    if (!this.getClients) return user;

    const userClients = this.getClients().get(user.id);
    const isOnline = userClients && userClients.size > 0;

    return {
      ...user,
      status: isOnline ? 'online' : 'offline'
    };
  }

  async getUserSettings(userId: number): Promise<any> {
    return await this.storage.getUserSettings(userId);
  }

  async updateUserSettings(userId: number, settings: any): Promise<any> {
    return await this.storage.updateUserSettings(userId, settings);
  }

  async updateUserStatus(userId: number, status: string): Promise<User | undefined> {
    // We no longer save status to DB, but we keep this method for backward compatibility
    // if other parts of the system still call it.
    // It returns the user with their dynamic status.
    const user = await this.getUserById(userId);
    return user;
  }

  getSafeUserData(user: User) {
    const enrichedUser = this.enrichUserWithStatus(user);
    return {
      id: enrichedUser.id,
      callsign: enrichedUser.callsign,
      fullName: enrichedUser.fullName,
      rank: enrichedUser.rank,
      status: enrichedUser.status,
      homeSite: enrichedUser.homeSite,
      siteStatus: enrichedUser.siteStatus
    };
  }
}
