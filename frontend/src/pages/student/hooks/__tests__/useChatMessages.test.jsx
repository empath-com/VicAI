import React from "react";
import { renderHook, act, waitFor } from "@testing-library/react";
import useChatMessages from "../useChatMessages";

let streamObserver;

vi.mock("aws-amplify/api", () => ({
  generateClient: () => ({
    graphql: () => ({
      subscribe: (observer) => {
        streamObserver = observer;
        return { unsubscribe: vi.fn() };
      },
    }),
  }),
}));

vi.mock("../../../../utils/socket", () => ({
  getSocket: vi.fn().mockResolvedValue({
    on: vi.fn(),
    off: vi.fn(),
  }),
}));

vi.mock("../useVoiceSocketMessages", () => ({
  default: vi.fn(),
}));

const emit = (payload) =>
  streamObserver.next({ data: { onTextStream: { data: JSON.stringify(payload) } } });

function renderChatHook() {
  const studentApi = {
    textGenerationStream: vi.fn().mockResolvedValue({ ok: true }),
    createMessage: vi.fn(),
    getMessages: vi.fn(),
    deleteLastMessage: vi.fn(),
    evaluateEmpathy: vi.fn(),
    updatePatientScore: vi.fn(),
  };

  return renderHook(() => {
    const [session, setSession] = React.useState({ session_id: "s1", session_name: "New chat" });
    const [sessions, setSessions] = React.useState([{ session_id: "s1", session_name: "New chat" }]);
    const [messages, setMessages] = React.useState([]);
    const [currentSessionId, setCurrentSessionId] = React.useState("s1");

    const hook = useChatMessages({
      group: { simulation_group_id: "g1" },
      patient: { patient_id: "p1" },
      session,
      setSession,
      setSessions,
      messages,
      setMessages,
      currentSessionId,
      setCurrentSessionId,
      creatingSession: false,
      setCreatingSession: vi.fn(),
      getAuth: vi.fn().mockResolvedValue({ email: "student@example.com" }),
      studentApi,
      empathyEnabled: false,
      setRealtimeEmpathy: vi.fn(),
      handleNewChat: vi.fn(),
      handleStreamingResponseRef: { current: null },
      isAItyping: false,
      setIsAItyping: vi.fn(),
    });

    return { hook, messages, session, sessions };
  });
}

const aiMessages = (result) => result.current.messages.filter((m) => m.student_sent === false);

describe("useChatMessages", () => {
  beforeEach(() => {
    streamObserver = null;
  });

  it("reconciles AppSync start/chunk/end stream into a final AI message", async () => {
    const studentApi = {
      textGenerationStream: vi.fn().mockResolvedValue({ ok: true }),
      createMessage: vi.fn(),
      getMessages: vi.fn(),
      deleteLastMessage: vi.fn(),
      evaluateEmpathy: vi.fn(),
      updatePatientScore: vi.fn(),
    };

    const { result } = renderHook(() => {
      const [session, setSession] = React.useState({
        session_id: "s1",
        session_name: "New chat",
      });
      const [sessions, setSessions] = React.useState([{ session_id: "s1", session_name: "New chat" }]);
      const [messages, setMessages] = React.useState([]);
      const [currentSessionId, setCurrentSessionId] = React.useState("s1");

      const hook = useChatMessages({
        group: { simulation_group_id: "g1" },
        patient: { patient_id: "p1" },
        session,
        setSession,
        setSessions,
        messages,
        setMessages,
        currentSessionId,
        setCurrentSessionId,
        creatingSession: false,
        setCreatingSession: vi.fn(),
        getAuth: vi.fn().mockResolvedValue({ email: "student@example.com" }),
        studentApi,
        empathyEnabled: false,
        setRealtimeEmpathy: vi.fn(),
        handleNewChat: vi.fn(),
        handleStreamingResponseRef: { current: null },
        isAItyping: false,
        setIsAItyping: vi.fn(),
      });

      return { hook, messages, session, sessions };
    });

    await waitFor(() => {
      expect(streamObserver).toBeTruthy();
    });

    await act(async () => {
      streamObserver.next({
        data: { onTextStream: { data: JSON.stringify({ type: "start", content: "" }) } },
      });
    });

    await act(async () => {
      streamObserver.next({
        data: { onTextStream: { data: JSON.stringify({ type: "chunk", content: "Hello" }) } },
      });
      streamObserver.next({
        data: { onTextStream: { data: JSON.stringify({ type: "chunk", content: " world" }) } },
      });
      streamObserver.next({
        data: {
          onTextStream: {
            data: JSON.stringify({ type: "end", content: "", session_name: "updated" }),
          },
        },
      });
    });

    await waitFor(() => {
      const aiMessages = result.current.messages.filter((m) => m.student_sent === false);
      expect(aiMessages).toHaveLength(1);
      expect(aiMessages[0].message_content).toBe("Hello world");
      expect(result.current.session.session_name).toBe("updated");
    });
  });

  it("orders chunks by seq while streaming", async () => {
    const { result } = renderChatHook();
    await waitFor(() => expect(streamObserver).toBeTruthy());

    await act(async () => {
      emit({ type: "start", content: "", stream_id: "a" });
      emit({ type: "chunk", content: " world", stream_id: "a", seq: 1 });
      emit({ type: "chunk", content: "Hello", stream_id: "a", seq: 0 });
    });

    await waitFor(() => {
      expect(aiMessages(result)).toHaveLength(1);
      expect(aiMessages(result)[0].message_content).toBe("Hello world");
    });
  });

  it("uses end.content when the last chunk arrives after end", async () => {
    const { result } = renderChatHook();
    await waitFor(() => expect(streamObserver).toBeTruthy());

    await act(async () => {
      emit({ type: "start", content: "", stream_id: "a" });
      emit({ type: "chunk", content: "Hello", stream_id: "a", seq: 0 });
      emit({ type: "end", content: "Hello world", stream_id: "a", chunk_count: 2 });
      emit({ type: "chunk", content: " world", stream_id: "a", seq: 1 });
    });

    await waitFor(() => {
      expect(aiMessages(result)).toHaveLength(1);
      expect(aiMessages(result)[0].message_content).toBe("Hello world");
      expect(aiMessages(result)[0]._streaming).toBe(false);
    });
  });

  it("ignores chunks from a previous stream and resets on a repeated start", async () => {
    const { result } = renderChatHook();
    await waitFor(() => expect(streamObserver).toBeTruthy());

    await act(async () => {
      emit({ type: "start", content: "", stream_id: "a" });
      emit({ type: "chunk", content: "partial", stream_id: "a", seq: 0 });
      emit({ type: "start", content: "", stream_id: "b" });
      emit({ type: "chunk", content: "stale", stream_id: "a", seq: 1 });
      emit({ type: "chunk", content: "Fresh reply", stream_id: "b", seq: 0 });
    });

    await waitFor(() => {
      expect(aiMessages(result)).toHaveLength(1);
      expect(aiMessages(result)[0].message_content).toBe("Fresh reply");
    });
  });
});
