import http from 'node:http';
import {
  setupDiscordForEvent,
  endEvent,
  cancelEvent,
  updatePostEventEmbed,
  syncDiscordEvent,
  createVcsForEvent,
  postEventLive,
  setupDiscordForShare,
  revokeDiscordShare,
} from './services/eventService.js';
import {
  announceLootResults,
  announceLootSessionStart,
  notifySnakeTurn,
  notifyStandaloneSnakeTurn,
  announceDraftOrder,
  notifyLootComplete,
  closeLootThreadIfDone,
} from './services/lootService.js';
import { postOrUpdateAuctionMessage, postOrUpdateStandaloneAuctionMessage } from './services/auctionService.js';
import { registerCommands } from './services/commandService.js';
import { queueRosterUpdate, notifyThreadJoin } from './services/rsvpService.js';
import { isAllyNoticePayload, isShareEndedPayload, isShareNoticePayload } from '@dem/shared';
import { handleAllyNotice } from './services/allyNoticeService.js';
import { handleShareNotice } from './services/shareNoticeService.js';
import { invalidateStatusTargets, refreshStatusEmbeds } from './services/statusService.js';
import { adminFeedTick } from './services/adminFeedService.js';
import { isWaitlistMoves, notifyWaitlistMoves } from './services/waitlistService.js';
import { notifyJobTaken, syncJobMessages } from './services/jobService.js';
import { announceStarStrings } from './services/starStringsService.js';
import { syncPushToTalk } from './services/pushToTalkService.js';
import { announceBriefing } from './services/briefingService.js';
import {
  setupDiscordForTournament,
  postMatchResult,
  postTournamentOpen,
  postTournamentComplete,
  postTournamentCancelled,
  addParticipantToThread,
  setupDraftThread,
  updateRegistrationEmbed,
  postMatchScheduled,
  announceH2hResult,
} from './services/tournamentService.js';

const TOO_BIG = Symbol('too big');

/** A small JSON request body (null if it isn't JSON). */
async function readJson(req: AsyncIterable<Buffer | string>): Promise<unknown> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) return TOO_BIG;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const PORT = parseInt(process.env['BOT_INTERNAL_PORT'] ?? '3002');

const INTERNAL_SECRET = process.env['BOT_INTERNAL_SECRET'];

export function startInternalServer() {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }

    if (INTERNAL_SECRET) {
      const auth = req.headers['authorization'];
      if (auth !== `Bearer ${INTERNAL_SECRET}`) {
        res.writeHead(401).end();
        return;
      }
    }

    // Ally notices (v1.10.0): the payload comes as JSON in the body.
    if (req.url === '/trigger/ally') {
      const payload = await readJson(req);
      if (payload === TOO_BIG) {
        res.writeHead(413).end();
        return;
      }
      if (!isAllyNoticePayload(payload)) {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(202).end();
      await handleAllyNotice(payload).catch((err) =>
        console.error(`[bot:internal] handleAllyNotice failed for ${payload.event} ${payload.linkId}:`, err),
      );
      return;
    }

    // The admin panel saved feed settings or asked for a test message (v1.13.0).
    if (req.url === '/trigger/admin-feed') {
      res.writeHead(202).end();
      await adminFeedTick();
      return;
    }

    // A StarStrings channel was chosen on the website (v1.35.0): post the current build there.
    if (req.url === '/trigger/starstrings') {
      res.writeHead(202).end();
      await announceStarStrings(true).catch((err) => console.error('[bot:internal] announceStarStrings failed:', err));
      return;
    }

    // A status channel setting changed on the website (v1.11.1).
    if (req.url === '/trigger/status') {
      res.writeHead(202).end();
      invalidateStatusTargets();
      await refreshStatusEmbeds().catch((err) => console.error('[bot:internal] refreshStatusEmbeds failed:', err));
      return;
    }

    // Shared-event notices (v1.11.0).
    if (req.url === '/trigger/share-notice') {
      const payload = await readJson(req);
      if (payload === TOO_BIG) {
        res.writeHead(413).end();
        return;
      }
      if (!isShareNoticePayload(payload)) {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(202).end();
      await handleShareNotice(payload).catch((err) =>
        console.error(`[bot:internal] handleShareNotice failed for ${payload.event} ${payload.shareId}:`, err),
      );
      return;
    }

    // A job was posted, edited, taken, left or closed on the website (v1.21.0).
    const jobMatch = req.url?.match(/^\/trigger\/job\/([^/]+)$/);
    if (jobMatch) {
      const jobId = jobMatch[1]!;
      const payload = await readJson(req);
      res.writeHead(202).end();
      const taken = (payload as { taken?: unknown } | null)?.taken;
      await syncJobMessages(jobId).catch((err) => console.error(`[bot:internal] Job sync failed for ${jobId}:`, err));
      if (typeof taken === 'string') await notifyJobTaken(jobId, taken);
      return;
    }

    // After-action notes were written or edited on a completed event (v1.19.0): redo its final summary.
    const aarMatch = req.url?.match(/^\/trigger\/after-action\/([^/]+)$/);
    if (aarMatch) {
      const eventId = aarMatch[1]!;
      res.writeHead(202).end();
      await updatePostEventEmbed(eventId).catch((err) =>
        console.error(`[bot:internal] After-action update failed for ${eventId}:`, err),
      );
      return;
    }

    // People the website moved off a role waitlist get a DM (v1.14.0).
    const waitlistMatch = req.url?.match(/^\/trigger\/waitlist-moved\/([^/]+)$/);
    if (waitlistMatch) {
      const eventId = waitlistMatch[1]!;
      const payload = await readJson(req);
      if (payload === TOO_BIG) {
        res.writeHead(413).end();
        return;
      }
      const moves = (payload as { moves?: unknown } | null)?.moves;
      if (!isWaitlistMoves(moves)) {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(202).end();
      await notifyWaitlistMoves(eventId, moves).catch((err) =>
        console.error(`[bot:internal] Waitlist DMs failed for ${eventId}:`, err),
      );
      return;
    }

    const setupMatch = req.url?.match(/^\/trigger\/event\/([^/]+)$/);
    if (setupMatch) {
      const eventId = setupMatch[1]!;
      res.writeHead(202).end();
      await setupDiscordForEvent(eventId).catch((err) =>
        console.error(`[bot:internal] setupDiscordForEvent failed for ${eventId}:`, err),
      );
      return;
    }

    const endMatch = req.url?.match(/^\/trigger\/end\/([^/]+)$/);
    if (endMatch) {
      const eventId = endMatch[1]!;
      res.writeHead(202).end();
      await endEvent(eventId).catch((err) => console.error(`[bot:internal] endEvent failed for ${eventId}:`, err));
      return;
    }

    const cancelMatch = req.url?.match(/^\/trigger\/cancel\/([^/]+)$/);
    if (cancelMatch) {
      const eventId = cancelMatch[1]!;
      res.writeHead(202).end();
      await cancelEvent(eventId).catch((err) =>
        console.error(`[bot:internal] cancelEvent failed for ${eventId}:`, err),
      );
      return;
    }

    const completeMatch = req.url?.match(/^\/trigger\/complete\/([^/]+)$/);
    if (completeMatch) {
      const eventId = completeMatch[1]!;
      res.writeHead(202).end();
      await updatePostEventEmbed(eventId).catch((err) =>
        console.error(`[bot:internal] updatePostEventEmbed failed for ${eventId}:`, err),
      );
      return;
    }

    const syncMatch = req.url?.match(/^\/trigger\/sync\/([^/]+)$/);
    if (syncMatch) {
      const eventId = syncMatch[1]!;
      res.writeHead(202).end();
      await syncDiscordEvent(eventId).catch((err) =>
        console.error(`[bot:internal] syncDiscordEvent failed for ${eventId}:`, err),
      );
      return;
    }

    // A briefing was published (v1.36.0): Briefing button on the roster, notice in the threads.
    const briefingMatch = req.url?.match(/^\/trigger\/briefing\/([^/]+)$/);
    if (briefingMatch) {
      const eventId = briefingMatch[1]!;
      res.writeHead(202).end();
      await announceBriefing(eventId).catch((err) =>
        console.error(`[bot:internal] announceBriefing failed for ${eventId}:`, err),
      );
      return;
    }

    const rsvpMatch = req.url?.match(/^\/trigger\/rsvp\/([^/]+)$/);
    if (rsvpMatch) {
      const eventId = rsvpMatch[1]!;
      res.writeHead(202).end();
      await queueRosterUpdate(eventId).catch((err) =>
        console.error(`[bot:internal] queueRosterUpdate failed for ${eventId}:`, err),
      );
      return;
    }

    // Fired by the API when a web-dashboard RSVP creates a *new* roster entry.
    // Adds the member to the event thread and posts a "👋 joined" notification.
    const rsvpJoinMatch = req.url?.match(/^\/trigger\/rsvp-join\/([^/]+)\/([^/]+)$/);
    if (rsvpJoinMatch) {
      const [, eventId, userId] = rsvpJoinMatch as [string, string, string];
      res.writeHead(202).end();
      await notifyThreadJoin(eventId, userId).catch((err) =>
        console.error(`[bot:internal] notifyThreadJoin failed for event ${eventId} user ${userId}:`, err),
      );
      return;
    }

    const draftOrderMatch = req.url?.match(/^\/trigger\/draft-order\/([^/]+)$/);
    if (draftOrderMatch) {
      const eventId = draftOrderMatch[1]!;
      res.writeHead(202).end();
      await announceDraftOrder(eventId).catch((err) =>
        console.error(`[bot:internal] announceDraftOrder failed for ${eventId}:`, err),
      );
      return;
    }

    const lootSessionStartMatch = req.url?.match(/^\/trigger\/loot-session-start\/([^/]+)$/);
    if (lootSessionStartMatch) {
      const sessionId = lootSessionStartMatch[1]!;
      res.writeHead(202).end();
      await announceLootSessionStart(sessionId).catch((err) =>
        console.error(`[bot:internal] announceLootSessionStart failed for ${sessionId}:`, err),
      );
      return;
    }

    // A delivery was marked: close the event's thread once everything is delivered (v1.22.0).
    const deliveredMatch = req.url?.match(/^\/trigger\/loot-delivered\/([^/]+)$/);
    if (deliveredMatch) {
      const sessionId = deliveredMatch[1]!;
      res.writeHead(202).end();
      await closeLootThreadIfDone(sessionId).catch((err) =>
        console.error(`[bot:internal] closeLootThreadIfDone failed for ${sessionId}:`, err),
      );
      return;
    }

    const lootMatch = req.url?.match(/^\/trigger\/loot\/([^/]+)$/);
    if (lootMatch) {
      const sessionId = lootMatch[1]!;
      res.writeHead(202).end();
      await announceLootResults(sessionId).catch((err) =>
        console.error(`[bot:internal] announceLootResults failed for ${sessionId}:`, err),
      );
      return;
    }

    const snakeTurnMatch = req.url?.match(/^\/trigger\/snake-turn\/([^/]+)$/);
    if (snakeTurnMatch) {
      const eventId = snakeTurnMatch[1]!;
      res.writeHead(202).end();
      await notifySnakeTurn(eventId).catch((err) =>
        console.error(`[bot:internal] notifySnakeTurn failed for ${eventId}:`, err),
      );
      return;
    }

    const standaloneSnakeTurnMatch = req.url?.match(/^\/trigger\/standalone-snake-turn\/([^/]+)$/);
    if (standaloneSnakeTurnMatch) {
      const sessionId = standaloneSnakeTurnMatch[1]!;
      res.writeHead(202).end();
      await notifyStandaloneSnakeTurn(sessionId).catch((err) =>
        console.error(`[bot:internal] notifyStandaloneSnakeTurn failed for ${sessionId}:`, err),
      );
      return;
    }

    const lootCompleteMatch = req.url?.match(/^\/trigger\/loot-complete\/([^/]+)$/);
    if (lootCompleteMatch) {
      const sessionId = lootCompleteMatch[1]!;
      res.writeHead(202).end();
      await notifyLootComplete(sessionId).catch((err) =>
        console.error(`[bot:internal] notifyLootComplete failed for ${sessionId}:`, err),
      );
      return;
    }

    const startMatch = req.url?.match(/^\/trigger\/start\/([^/]+)$/);
    if (startMatch) {
      const eventId = startMatch[1]!;
      res.writeHead(202).end();
      await postEventLive(eventId).catch((err) =>
        console.error(`[bot:internal] postEventLive (force-start) failed for ${eventId}:`, err),
      );
      return;
    }

    const shareAcceptedMatch = req.url?.match(/^\/trigger\/share-accepted\/([^/]+)$/);
    if (shareAcceptedMatch) {
      const shareId = shareAcceptedMatch[1]!;
      res.writeHead(202).end();
      await setupDiscordForShare(shareId).catch((err) =>
        console.error(`[bot:internal] setupDiscordForShare failed for ${shareId}:`, err),
      );
      return;
    }

    // A share ended (v1.71.0: the ally left or the host removed it). The body says how,
    // and who was taken off the roster; without one, only the Discord copy is cleaned up.
    const shareRevokedMatch = req.url?.match(/^\/trigger\/share-revoked\/([^/]+)$/);
    if (shareRevokedMatch) {
      const shareId = shareRevokedMatch[1]!;
      const payload = await readJson(req);
      if (payload === TOO_BIG) {
        res.writeHead(413).end();
        return;
      }
      const ended = isShareEndedPayload(payload) ? payload : undefined;
      if (payload !== null && payload !== undefined && !ended) {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(202).end();
      await revokeDiscordShare(shareId, ended).catch((err) =>
        console.error(`[bot:internal] revokeDiscordShare failed for ${shareId}:`, err),
      );
      return;
    }

    const createVcsMatch = req.url?.match(/^\/trigger\/create-vcs\/([^/]+)$/);
    if (createVcsMatch) {
      const eventId = createVcsMatch[1]!;
      res.writeHead(202).end();
      await createVcsForEvent(eventId).catch((err) =>
        console.error(`[bot:internal] createVcsForEvent failed for ${eventId}:`, err),
      );
      return;
    }

    const auctionStartMatch = req.url?.match(/^\/trigger\/auction-start\/([^/]+)$/);
    if (auctionStartMatch) {
      const auctionId = auctionStartMatch[1]!;
      res.writeHead(202).end();
      await postOrUpdateAuctionMessage(auctionId).catch((err) =>
        console.error(`[bot:internal] postOrUpdateAuctionMessage (start) failed for ${auctionId}:`, err),
      );
      return;
    }

    const auctionBidMatch = req.url?.match(/^\/trigger\/auction-bid\/([^/]+)$/);
    if (auctionBidMatch) {
      const auctionId = auctionBidMatch[1]!;
      res.writeHead(202).end();
      await postOrUpdateAuctionMessage(auctionId).catch((err) =>
        console.error(`[bot:internal] postOrUpdateAuctionMessage (bid) failed for ${auctionId}:`, err),
      );
      return;
    }

    const auctionCloseMatch = req.url?.match(/^\/trigger\/auction-close\/([^/]+)$/);
    if (auctionCloseMatch) {
      const auctionId = auctionCloseMatch[1]!;
      res.writeHead(202).end();
      await postOrUpdateAuctionMessage(auctionId).catch((err) =>
        console.error(`[bot:internal] postOrUpdateAuctionMessage (close) failed for ${auctionId}:`, err),
      );
      return;
    }

    const standaloneAuctionStartMatch = req.url?.match(/^\/trigger\/standalone-auction-start\/([^/]+)$/);
    if (standaloneAuctionStartMatch) {
      const auctionId = standaloneAuctionStartMatch[1]!;
      res.writeHead(202).end();
      await postOrUpdateStandaloneAuctionMessage(auctionId).catch((err) =>
        console.error(`[bot:internal] postOrUpdateStandaloneAuctionMessage (start) failed for ${auctionId}:`, err),
      );
      return;
    }

    const standaloneAuctionBidMatch = req.url?.match(/^\/trigger\/standalone-auction-bid\/([^/]+)$/);
    if (standaloneAuctionBidMatch) {
      const auctionId = standaloneAuctionBidMatch[1]!;
      res.writeHead(202).end();
      await postOrUpdateStandaloneAuctionMessage(auctionId).catch((err) =>
        console.error(`[bot:internal] postOrUpdateStandaloneAuctionMessage (bid) failed for ${auctionId}:`, err),
      );
      return;
    }

    const standaloneAuctionCloseMatch = req.url?.match(/^\/trigger\/standalone-auction-close\/([^/]+)$/);
    if (standaloneAuctionCloseMatch) {
      const auctionId = standaloneAuctionCloseMatch[1]!;
      res.writeHead(202).end();
      await postOrUpdateStandaloneAuctionMessage(auctionId).catch((err) =>
        console.error(`[bot:internal] postOrUpdateStandaloneAuctionMessage (close) failed for ${auctionId}:`, err),
      );
      return;
    }

    // Push-to-talk settings or an event's switch changed (v1.84.0).
    const pttMatch = req.url?.match(/^\/trigger\/ptt\/(\d+)(?:\/([^/]+))?$/);
    if (pttMatch) {
      res.writeHead(202).end();
      await syncPushToTalk(pttMatch[1]!, pttMatch[2]).catch((err) =>
        console.error(`[bot:internal] syncPushToTalk failed for ${pttMatch[1]}:`, err),
      );
      return;
    }

    if (req.url === '/trigger/register-commands') {
      res.writeHead(202).end();
      await registerCommands(undefined, { force: true }).catch((err) =>
        console.error('[bot:internal] registerCommands failed:', err),
      );
      return;
    }

    const tournamentCreatedMatch = req.url?.match(/^\/trigger\/tournament-created\/([^/]+)$/);
    if (tournamentCreatedMatch) {
      const tournamentId = tournamentCreatedMatch[1]!;
      res.writeHead(202).end();
      await setupDraftThread(tournamentId).catch((err) =>
        console.error(`[bot:internal] setupDraftThread failed for ${tournamentId}:`, err),
      );
      return;
    }

    const tournamentRosterMatch = req.url?.match(/^\/trigger\/tournament-roster\/([^/]+)$/);
    if (tournamentRosterMatch) {
      const tournamentId = tournamentRosterMatch[1]!;
      res.writeHead(202).end();
      await updateRegistrationEmbed(tournamentId).catch((err) =>
        console.error(`[bot:internal] updateRegistrationEmbed failed for ${tournamentId}:`, err),
      );
      return;
    }

    const tournamentStartMatch = req.url?.match(/^\/trigger\/tournament-start\/([^/]+)$/);
    if (tournamentStartMatch) {
      const tournamentId = tournamentStartMatch[1]!;
      res.writeHead(202).end();
      await setupDiscordForTournament(tournamentId).catch((err) =>
        console.error(`[bot:internal] setupDiscordForTournament failed for ${tournamentId}:`, err),
      );
      return;
    }

    const tournamentOpenMatch = req.url?.match(/^\/trigger\/tournament-open\/([^/]+)$/);
    if (tournamentOpenMatch) {
      const tournamentId = tournamentOpenMatch[1]!;
      res.writeHead(202).end();
      await postTournamentOpen(tournamentId).catch((err) =>
        console.error(`[bot:internal] postTournamentOpen failed for ${tournamentId}:`, err),
      );
      return;
    }

    const tournamentMatchResultMatch = req.url?.match(/^\/trigger\/tournament-match-result\/([^/]+)$/);
    if (tournamentMatchResultMatch) {
      const matchId = tournamentMatchResultMatch[1]!;
      res.writeHead(202).end();
      await postMatchResult(matchId).catch((err) =>
        console.error(`[bot:internal] postMatchResult failed for ${matchId}:`, err),
      );
      return;
    }

    const h2hMatch = req.url?.match(/^\/trigger\/tournament-h2h\/([^/]+)\/([^/]+)$/);
    if (h2hMatch) {
      const [, histIdA, histIdB] = h2hMatch as [string, string, string];
      res.writeHead(202).end();
      await announceH2hResult(histIdA, histIdB).catch((err) =>
        console.error(`[bot:internal] announceH2hResult failed for ${histIdA}/${histIdB}:`, err),
      );
      return;
    }

    const tournamentCompleteMatch = req.url?.match(/^\/trigger\/tournament-complete\/([^/]+)$/);
    if (tournamentCompleteMatch) {
      const tournamentId = tournamentCompleteMatch[1]!;
      res.writeHead(202).end();
      await postTournamentComplete(tournamentId).catch((err) =>
        console.error(`[bot:internal] postTournamentComplete failed for ${tournamentId}:`, err),
      );
      return;
    }

    const tournamentCancelMatch = req.url?.match(/^\/trigger\/tournament-cancel\/([^/]+)$/);
    if (tournamentCancelMatch) {
      const tournamentId = tournamentCancelMatch[1]!;
      res.writeHead(202).end();
      await postTournamentCancelled(tournamentId).catch((err) =>
        console.error(`[bot:internal] postTournamentCancelled failed for ${tournamentId}:`, err),
      );
      return;
    }

    const tournamentMatchScheduledMatch = req.url?.match(/^\/trigger\/tournament-match-scheduled\/([^/]+)$/);
    if (tournamentMatchScheduledMatch) {
      const matchId = tournamentMatchScheduledMatch[1]!;
      res.writeHead(202).end();
      await postMatchScheduled(matchId).catch((err) =>
        console.error(`[bot:internal] postMatchScheduled failed for ${matchId}:`, err),
      );
      return;
    }

    const tournamentParticipantMatch = req.url?.match(/^\/trigger\/tournament-participant-joined\/([^/]+)\/([^/]+)$/);
    if (tournamentParticipantMatch) {
      const tournamentId = tournamentParticipantMatch[1]!;
      const discordId = tournamentParticipantMatch[2]!;
      res.writeHead(202).end();
      await addParticipantToThread(tournamentId, discordId).catch((err) =>
        console.error(`[bot:internal] addParticipantToThread failed for ${tournamentId}/${discordId}:`, err),
      );
      return;
    }

    res.writeHead(404).end();
  });

  // Only this container can call it unless BOT_INTERNAL_SECRET is set (v1.59.1).
  // Railway's private network reaches 0.0.0.0, which a split bot service
  // (RAILWAY.md) needs; it must then have the secret. ASOP runs the bot in the
  // API's container, where 127.0.0.1 is enough.
  const host = process.env['BOT_INTERNAL_HOST'] ?? (INTERNAL_SECRET ? '0.0.0.0' : '127.0.0.1');
  if (host !== '127.0.0.1' && host !== 'localhost' && !INTERNAL_SECRET) {
    console.warn(
      `[bot] Internal server on ${host} without BOT_INTERNAL_SECRET: anyone who can reach it can trigger it`,
    );
  }
  server.listen(PORT, host, () => {
    console.log(`[bot] Internal server listening on ${host}:${PORT}`);
  });
}
