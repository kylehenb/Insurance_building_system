import type { McpTool } from '@/lib/mcp/server'
import { findWorkOrders } from '@/lib/mcp/tools/work-orders'
import { getWorkOrderEmail, sendWorkOrder } from '@/lib/mcp/tools/work-order-send'
import { createWorkOrderTool, createWorkOrdersFromQuote, editWorkOrderItems, getWorkOrder, updateWorkOrderTool } from '@/lib/mcp/tools/work-order-edit'
import { approveQuoteTool, createQuoteTool, editQuoteItems, findLineItemsTool, getQuote, updateQuoteTool } from '@/lib/mcp/tools/quotes'
import { createInvoiceTool, editInvoiceItems, getInvoice, updateInvoiceTool, voidInvoiceTool } from '@/lib/mcp/tools/invoices'
import { createReportTool, getReport, updateReportTool } from '@/lib/mcp/tools/reports'
import { getDocumentEmail, listJobDocumentsTool, sendDocuments } from '@/lib/mcp/tools/documents'
import { previewDocument } from '@/lib/mcp/tools/preview'
import { getClearanceCertificate, sendClearanceCertificate } from '@/lib/mcp/tools/clearance'
import { getInspectionPackage, sendInspectionPackage } from '@/lib/mcp/tools/inspection-package'
import { getJobExcess, setJobExcessDecision } from '@/lib/mcp/tools/excess'
import { getSigning, resendSigningRequestTool, sendForSignatureTool } from '@/lib/mcp/tools/signing'
import { createOrderFromEmail, findOrderEmails, linkOrderToJob, listInsurerOrders, lodgeOrder, updateInsurerOrder } from '@/lib/mcp/tools/orders'
import { getEmail, listJobEmails, replyToEmailTool } from '@/lib/mcp/tools/emails'
import { readEmailAttachment } from '@/lib/mcp/tools/attachments'
import { saveEmailPhotos } from '@/lib/mcp/tools/email-photos'
import { linkEmailToJob, saveEmail } from '@/lib/mcp/tools/inbox'
import { recoverDroppedEmails } from '@/lib/mcp/tools/recovery'
import { addJobNote, findJob, getJobHistory, getJobSummary } from '@/lib/mcp/tools/jobs'
import { findContact } from '@/lib/mcp/tools/contacts'
import { addBusinessTool, deleteBusinessTool, getBusinessTool, updateBusinessTool } from '@/lib/mcp/tools/businesses'
import { decideApprovalTool, listApprovalsTool } from '@/lib/mcp/tools/approvals'
import { listActivityTool } from '@/lib/mcp/tools/activity'
import { getBriefing, getJobPlan, planJobTool } from '@/lib/mcp/tools/plans'
import { confirmActionCard, listActionCards, readActionCard, skipActionCard, starEmail, undoAutoActionCard, updateActionCard } from '@/lib/mcp/tools/action-cards'
import { fileConversation, listJobFiles, listMailbox, organiseEmails, readConversation, saveDraftTool, sendEmailTool } from '@/lib/mcp/tools/mailbox'
import { getJobPhoto } from '@/lib/mcp/tools/job-attachments'
import { addTodo, changeFollowUp, listFollowUps, listWaitingOn, setFollowUp } from '@/lib/mcp/tools/follow-ups'
import { addJobAppointment, bookInspection, getFieldAppLink } from '@/lib/mcp/tools/calendar'
import { bookTradeVisit, getSchedule, listUnbooked } from '@/lib/mcp/tools/schedule'
import { listDoneForYou, undoDoneForYou } from '@/lib/mcp/tools/auto-actions'
import { getOfficeMemory, passOn, remember } from '@/lib/mcp/tools/memory'
import { readManual, updateManual } from '@/lib/mcp/tools/manual'
import { closeJobTool, reopenJobTool } from '@/lib/mcp/tools/close-jobs'
import { updateJobContactTool, updateJobDetailsTool } from '@/lib/mcp/tools/job-details'
import { decideHealthSuggestion, getAiCosts, getHealthCheck, listHealthSuggestions } from '@/lib/mcp/tools/health'
import { getAutomationBoard } from '@/lib/mcp/tools/automation-board'
import { decideCardStage, listCardStages } from '@/lib/mcp/tools/card-stages'
import { decideBillTool, getBillTool, getJobCostsTool, listBillsTool } from '@/lib/mcp/tools/bills'
import { billAutoApproveTool } from '@/lib/mcp/tools/bill-auto-approve'
import { listStatementsTool } from '@/lib/mcp/tools/statements'
import { createPaymentRunTool, getPaymentRunTool, listPaymentRunsTool, sendRemittancesTool, updatePaymentRunTool } from '@/lib/mcp/tools/payment-runs'
import { callPhoneTool, listTextsTool, sendTextTool } from '@/lib/mcp/tools/phone'

// Every tool the voice connector offers. Add new tools here and to the
// "Voice connector" section of the tech spec.
export const MCP_TOOLS: McpTool[] = [
  findJob,
  getJobSummary,
  getJobHistory,
  addJobNote,
  addJobAppointment,
  bookInspection,
  getFieldAppLink,
  bookTradeVisit,
  getSchedule,
  listUnbooked,
  listDoneForYou,
  undoDoneForYou,
  remember,
  passOn,
  getOfficeMemory,
  readManual,
  updateManual,
  closeJobTool,
  reopenJobTool,
  updateJobDetailsTool,
  updateJobContactTool,
  findWorkOrders,
  getWorkOrder,
  createWorkOrdersFromQuote,
  createWorkOrderTool,
  updateWorkOrderTool,
  editWorkOrderItems,
  getWorkOrderEmail,
  sendWorkOrder,
  listJobDocumentsTool,
  getDocumentEmail,
  previewDocument,
  sendDocuments,
  getClearanceCertificate,
  sendClearanceCertificate,
  getInspectionPackage,
  sendInspectionPackage,
  getQuote,
  findLineItemsTool,
  createQuoteTool,
  updateQuoteTool,
  approveQuoteTool,
  editQuoteItems,
  getInvoice,
  createInvoiceTool,
  updateInvoiceTool,
  editInvoiceItems,
  voidInvoiceTool,
  getReport,
  createReportTool,
  updateReportTool,
  getJobExcess,
  setJobExcessDecision,
  getSigning,
  sendForSignatureTool,
  resendSigningRequestTool,
  listInsurerOrders,
  findOrderEmails,
  createOrderFromEmail,
  lodgeOrder,
  updateInsurerOrder,
  linkOrderToJob,
  listJobEmails,
  getEmail,
  replyToEmailTool,
  readEmailAttachment,
  saveEmailPhotos,
  saveEmail,
  linkEmailToJob,
  recoverDroppedEmails,
  listMailbox,
  readConversation,
  organiseEmails,
  listJobFiles,
  getJobPhoto,
  sendEmailTool,
  saveDraftTool,
  fileConversation,
  getBriefing,
  getJobPlan,
  planJobTool,
  listActionCards,
  readActionCard,
  confirmActionCard,
  skipActionCard,
  undoAutoActionCard,
  updateActionCard,
  starEmail,
  setFollowUp,
  addTodo,
  listFollowUps,
  changeFollowUp,
  listWaitingOn,
  listApprovalsTool,
  decideApprovalTool,
  listActivityTool,
  findContact,
  getBusinessTool,
  addBusinessTool,
  updateBusinessTool,
  deleteBusinessTool,
  sendTextTool,
  listTextsTool,
  callPhoneTool,
  getHealthCheck,
  getAiCosts,
  listHealthSuggestions,
  decideHealthSuggestion,
  getAutomationBoard,
  listCardStages,
  decideCardStage,
  listBillsTool,
  getBillTool,
  decideBillTool,
  getJobCostsTool,
  listPaymentRunsTool,
  getPaymentRunTool,
  createPaymentRunTool,
  updatePaymentRunTool,
  sendRemittancesTool,
  billAutoApproveTool,
  listStatementsTool,
]
