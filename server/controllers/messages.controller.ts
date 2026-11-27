import { Response } from 'express';
import { AuthRequest } from '../auth';
import { MessagesService } from '../services/messages.service';
import { notificationService } from '../services/notification.service';
import type { DeliveryStatus, Message } from '@shared/schema';
import type { FederationService } from '../federation/federation.service';
import type { MessageStatusService } from '../services/message-status.service';

type BroadcastFunction = (conversationId: number, message: any) => Promise<void>;

export class MessagesController {
  constructor(
    private messagesService: MessagesService,
    private broadcastToConversation?: BroadcastFunction,
    private federation?: Pick<FederationService, 'publishMessage' | 'publishMessageDeleted'>,
    private messageStatus?: MessageStatusService
  ) { }

  /**
   * Hand a new message to the other sites in its conversation (if any) and work out the status
   * its sender should see. Federation problems never fail the send: the message is stored here.
   */
  private async dispatch(message: Message, memberIds: number[]): Promise<DeliveryStatus> {
    let pendingRemote = false;
    try {
      pendingRemote = (await this.federation?.publishMessage(message)) ?? false;
    } catch (error) {
      console.error(`[MessagesController] Failed to queue message ${message.id} for other sites:`, error);
    }
    if (!this.messageStatus) return message.deliveryStatus as DeliveryStatus;
    return this.messageStatus.statusAfterCreate(message, memberIds, pendingRemote);
  }

  sendMessage = async (req: AuthRequest, res: Response): Promise<Response | void> => {
    try {
      const userId = req.session?.user?.id;
      if (!userId) {
        return res.status(400).json({ message: 'User ID not found in session' });
      }

      const { conversationId, content, replyToId, classification, hasAttachment, attachmentType, attachmentUrl, attachmentName, attachmentSize, attachmentThumbnailUrl } = req.body;

      const message = await this.messagesService.sendMessage({
        content,
        senderId: userId,
        conversationId: parseInt(conversationId),
        classification: classification || 'UNCLASSIFIED',
        replyToId: replyToId ? parseInt(replyToId) : undefined,
        hasAttachment: hasAttachment || false,
        attachmentType,
        attachmentUrl,
        attachmentName,
        attachmentSize: attachmentSize ? parseInt(attachmentSize) : undefined,
        attachmentThumbnailUrl: attachmentThumbnailUrl || undefined,
      });

      // Get sender info for notifications
      const sender = await this.messagesService.getUser(userId);
      const senderName = sender?.callsign || sender?.fullName || 'Someone';

      const members = await this.messagesService.getConversationMembers(parseInt(conversationId));
      const deliveryStatus = await this.dispatch(message, members.map((member) => member.userId));

      // Broadcast to conversation members
      console.log('[MessagesController] broadcastToConversation exists?', !!this.broadcastToConversation);
      if (this.broadcastToConversation) {
        const broadcastPayload = {
          type: 'new_message',
          payload: {
            ...message,
            deliveryStatus,
            conversationId: parseInt(conversationId),
            senderName,  // Include senderName for mobile notifications
            senderId: userId  // Ensure senderId is included as number
          }
        };
        console.log('[MessagesController] Broadcasting new message to conversation', parseInt(conversationId));
        console.log('[MessagesController] Broadcast payload:', JSON.stringify({
          type: broadcastPayload.type,
          senderId: broadcastPayload.payload.senderId,
          senderName: broadcastPayload.payload.senderName,
          content: broadcastPayload.payload.content?.substring(0, 50)
        }));
        await this.broadcastToConversation(parseInt(conversationId), broadcastPayload);
        console.log('[MessagesController] Broadcast completed');
      } else {
        console.log('[MessagesController] ⚠️ broadcastToConversation is NOT available!');
      }

      // Send push notifications to offline conversation members (deduped via NotificationService)
      try {
        const conversation = await this.messagesService.getConversation(parseInt(conversationId));
        const conversationName = conversation?.isGroup ? conversation.name : undefined;

        for (const member of members) {
          if (member.userId !== userId) {
            await notificationService.notifyMessage(
              member.userId,
              senderName,
              content,
              parseInt(conversationId),
              conversationName || undefined
            );
          }
        }
      } catch (error) {
        console.error('[MessagesController] Error sending notifications:', error);
      }

      return res.status(201).json({ ...message, deliveryStatus });
    } catch (error) {
      console.error('Error sending message:', error);
      return res.status(500).json({ message: 'Failed to send message' });
    }
  };

  getMessages = async (req: AuthRequest, res: Response): Promise<Response | void> => {
    try {
      const userId = req.session?.user?.id;
      if (!userId) {
        return res.status(400).json({ message: 'User ID not found in session' });
      }

      const conversationId = parseInt(req.params.id);
      const limit = req.query.limit ? parseInt(req.query.limit as string) : undefined;
      const offset = req.query.offset ? parseInt(req.query.offset as string) : undefined;

      const result = await this.messagesService.getConversationMessages(conversationId, userId, limit, offset);

      return res.json(result);
    } catch (error) {
      console.error('Error fetching messages:', error);
      return res.status(500).json({ message: 'Failed to fetch messages' });
    }
  };

  deleteMessage = async (req: AuthRequest, res: Response): Promise<Response | void> => {
    try {
      const userId = req.session?.user?.id;
      if (!userId) {
        return res.status(400).json({ message: 'User ID not found in session' });
      }

      const messageId = parseInt(req.params.id);
      const { deleteForEveryone } = req.body;

      // Get message info before deleting (needed for broadcast)
      const message = await this.messagesService.getMessage(messageId);

      await this.messagesService.deleteMessage(messageId, userId, deleteForEveryone || false);

      // Broadcast deletion to other participants in real-time
      if (deleteForEveryone && message && Number(message.senderId) === userId && message.conversationId && this.broadcastToConversation) {
        console.log('[MessagesController] Broadcasting message_deleted to conversation', message.conversationId);
        await this.broadcastToConversation(message.conversationId, {
          type: 'message_deleted',
          payload: {
            messageId,
            conversationId: message.conversationId,
            deletedByUserId: userId,
          }
        });

        try {
          await this.federation?.publishMessageDeleted(message);
        } catch (error) {
          console.error(`[MessagesController] Failed to queue deletion of message ${messageId} for other sites:`, error);
        }
      }

      return res.json({ message: 'Message deleted successfully' });
    } catch (error) {
      console.error('Error deleting message:', error);
      return res.status(500).json({ message: 'Failed to delete message' });
    }
  };

  forwardMessage = async (req: AuthRequest, res: Response): Promise<Response | void> => {
    try {
      const userId = req.session?.user?.id;
      if (!userId) {
        return res.status(400).json({ message: 'User ID not found in session' });
      }

      const messageId = parseInt(req.params.id);
      const { targetConversationIds } = req.body;

      const messages = await this.messagesService.forwardMessage(messageId, targetConversationIds, userId);

      // Broadcast and notify for each forwarded message (#3 Forwarding Notifications)
      const sender = await this.messagesService.getUser(userId);
      const senderName = sender?.callsign || sender?.fullName || 'Someone';

      for (const msg of messages) {
        const convId = msg.conversationId;
        if (!convId) continue;
        const convMembers = await this.messagesService.getConversationMembers(convId);
        const deliveryStatus = await this.dispatch(msg, convMembers.map((member) => member.userId));

        // Broadcast via WebSocket to conversation members
        if (this.broadcastToConversation) {
          await this.broadcastToConversation(convId, {
            type: 'new_message',
            payload: {
              ...msg,
              deliveryStatus,
              conversationId: convId,
              senderName,
              senderId: userId,
            },
          });
        }

        // Push notifications to offline members
        try {
          const members = await this.messagesService.getConversationMembers(convId);
          const conversation = await this.messagesService.getConversation(convId);
          const conversationName = conversation?.isGroup ? conversation.name : undefined;
          const content = msg.content || 'Forwarded message';

          for (const member of members) {
            if (member.userId !== userId && msg.conversationId) {
              await notificationService.notifyMessage(
                member.userId,
                senderName,
                content,
                msg.conversationId,
                conversationName || undefined
              );
            }
          }
        } catch (error) {
          console.error(`[MessagesController] Error sending forward notifications for conv ${convId}:`, error);
        }
      }

      return res.status(201).json(messages);
    } catch (error) {
      console.error('Error forwarding message:', error);
      return res.status(500).json({ message: 'Failed to forward message' });
    }
  };
}
