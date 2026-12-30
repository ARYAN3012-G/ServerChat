/**
 * Server role hierarchy. A member can only act on members ranked strictly below them,
 * so an admin cannot kick another admin and nobody can touch the owner.
 *
 *   owner > admin > moderator > member
 *
 * What each rank may do in a server:
 *   member     read and post (where the channel's postRole allows), react, vote, create invites
 *   moderator  + delete anyone's message, pin/unpin, time members out, kick, bypass slow mode,
 *               @everyone, view the audit log
 *   admin      + ban/unban, change roles below admin, channel permissions and slow mode,
 *               custom emoji, list/revoke invites, edit server
 *   owner      + promote to admin, transfer ownership, delete server
 */
const ROLES = ['member', 'moderator', 'admin', 'owner'];
const RANK = Object.freeze({ member: 0, moderator: 1, admin: 2, owner: 3 });

const rank = (role) => RANK[role] ?? -1;
const atLeast = (role, minimum) => rank(role) >= rank(minimum);
/** May `actorRole` act on a member holding `targetRole`? */
const outranks = (actorRole, targetRole) => rank(actorRole) > rank(targetRole);

const memberOf = (server, userId) =>
    (server?.members || []).find(m => String(m.user?._id || m.user) === String(userId)) || null;

const isBanned = (server, userId) =>
    (server?.bans || []).some(b => String(b.user?._id || b.user) === String(userId));

module.exports = { ROLES, RANK, rank, atLeast, outranks, memberOf, isBanned };
