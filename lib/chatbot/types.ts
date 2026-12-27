// ============================================================
// Confairo Chatbot — TypeScript Types
// ============================================================

export type UserRole = "guest" | "participant" | "organizer" | "reviewer" | "admin";

export type MessageRole = "user" | "assistant" | "system";

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  createdAt: string;
  isStreaming?: boolean; // ephemeral — only on client during stream
  citations?: Citation[];
  queryLogId?: string | null;
  feedback?: -1 | 1 | null;
}

export interface ChatSession {
  id: string;
  userId: string | null;
  userRole: UserRole;
  createdAt: string;
  updatedAt: string;
}

export interface ChatbotSettings {
  enabled: boolean;
  welcomeMessage: string;
  botName: string;
  primaryColor: string;
}

export interface Citation {
  index: number;
  documentId: string;
  title: string;
  sourceType: string;
  url: string | null;
  conferenceId: string | null;
  vectorScore: number;
  keywordScore: number;
  rrfScore: number;
}

export interface ChatDocument {
  id: string;
  content: string;
  metadata: {
    type: "faq" | "conference" | "guide" | "deadline";
    title?: string;
    source?: string;
    url?: string;
    tags?: string[];
  };
  similarity?: number;
}

export interface QuickAction {
  id: string;
  label: string;
  icon: string;
  query: string;
}

// API request / response shapes
export interface ChatRequest {
  message: string;
  sessionId: string | null;
  conferenceId?: string | null;
}

export interface ChatStreamEvent {
  type: "token" | "citations" | "meta" | "done" | "error";
  content?: string;
  citations?: Citation[];
  queryLogId?: string | null;
  error?: string;
}

export interface SessionCreateResponse {
  session: ChatSession;
  messages: ChatMessage[];
}

export interface SettingsUpdateRequest {
  enabled?: boolean;
  welcomeMessage?: string;
  botName?: string;
}

export interface KnowledgeSeedRequest {
  documents: Array<{
    content: string;
    metadata: ChatDocument["metadata"];
  }>;
}
