import { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach } from 'vitest';

const prisma = new PrismaClient();

// Wipe all data before each test in dependency order (children before parents)
beforeEach(async () => {
  await prisma.$transaction([
    prisma.correctionEvent.deleteMany(),
    prisma.correctionConfirmation.deleteMany(),
    prisma.dataCorrection.deleteMany(),
    prisma.dataReviewer.deleteMany(),
    prisma.errorEvent.deleteMany(),
    prisma.errorGroupState.deleteMany(),
    prisma.adminLog.deleteMany(),
    prisma.adminConfig.deleteMany(),
    prisma.aiAssistant.deleteMany(),
    prisma.aiUsage.deleteMany(),
    prisma.aiFlag.deleteMany(),
    prisma.aiNoticeSeen.deleteMany(),
    prisma.downloadClick.deleteMany(),
    prisma.partnerChange.deleteMany(),
    prisma.partnerIdempotency.deleteMany(),
    prisma.partnerCallLog.deleteMany(),
    prisma.partner.deleteMany(),
    prisma.connectorAuth.deleteMany(),
    prisma.connectorGrant.deleteMany(),
    prisma.desktopToken.deleteMany(),
    prisma.deviceAuthRequest.deleteMany(),
    prisma.ownedBlueprint.deleteMany(),
    prisma.blueprintSharing.deleteMany(),
    prisma.blueprintSyncBatch.deleteMany(),
    prisma.overlayAlertAck.deleteMany(),
    prisma.desktopPresence.deleteMany(),
    prisma.desktopActionLog.deleteMany(),
    prisma.helpOnIt.deleteMany(),
    prisma.helpCall.deleteMany(),
    prisma.partyEvent.deleteMany(),
    prisma.partyAsk.deleteMany(),
    prisma.partyMember.deleteMany(),
    prisma.party.deleteMany(),
    prisma.serviceHeartbeat.deleteMany(),
    prisma.dkpTransaction.deleteMany(),
    prisma.dkpBalance.deleteMany(),
    prisma.lootAssignment.deleteMany(),
    prisma.lootItem.deleteMany(),
    prisma.lootSession.deleteMany(),
    prisma.eventReminder.deleteMany(),
    prisma.jobCrew.deleteMany(),
    prisma.job.deleteMany(),
    prisma.eventComment.deleteMany(),
    prisma.eventWaitlist.deleteMany(),
    prisma.eventRsvp.deleteMany(),
    prisma.event.deleteMany(),
    prisma.eventTemplate.deleteMany(),
    prisma.serverImage.deleteMany(),
    prisma.guildMember.deleteMany(),
    prisma.guildSettings.deleteMany(),
    prisma.account.deleteMany(),
    prisma.guild.deleteMany(),
    prisma.user.deleteMany(),
  ]);
});

afterAll(async () => {
  await prisma.$disconnect();
});
