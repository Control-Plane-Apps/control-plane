import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { statusActionFailureMessage } from "@t3tools/client-runtime/state/statusActionSupport";
import type { AssistantStatusBoard, ProjectStatus, EnvironmentId } from "@t3tools/contracts";
import { useRef, useState, type ReactNode } from "react";
import { Alert } from "react-native";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { StatusReplyAction } from "../status/StatusReplyAction";
import { statusReplyTagFor } from "../status/projectStatus.logic";
import { setStatusReplyTag } from "../status/statusReplyStore";
import { LinkedStatusComposer } from "./LinkedStatusComposer";
import { useOpenThread } from "./useNeedsYouActions";

type QuestionSource = Pick<
  AssistantStatusBoard,
  "environmentId" | "projectId" | "coordinatorThreadId" | "machineLabel"
> & {
  readonly homeId: EnvironmentId;
  readonly status: ProjectStatus;
  readonly direct: boolean;
};

export function OverviewQuestionAction(
  source: QuestionSource & {
    /** Draws the control that asks; the reply arrow when absent. */
    readonly renderTrigger?: (ask: () => void) => ReactNode;
  },
) {
  const openThread = useOpenThread();
  const sendRemote = useAtomCommand(serverEnvironment.assistantNeedsYouReply, {
    reportFailure: false,
  });
  const [composing, setComposing] = useState(false);
  const attempt = useRef<{ text: string; questionId: string } | null>(null);
  const { status, environmentId, coordinatorThreadId } = source;

  function ask() {
    if (source.direct) {
      setStatusReplyTag(
        scopedThreadKey(environmentId, coordinatorThreadId),
        statusReplyTagFor(status, "ask"),
      );
      openThread(environmentId, coordinatorThreadId);
    } else {
      attempt.current = null;
      setComposing(true);
    }
  }

  return (
    <>
      {source.renderTrigger ? source.renderTrigger(ask) : <StatusReplyAction onPress={ask} />}
      {composing ? (
        <LinkedStatusComposer
          title={status.title}
          asking
          onClose={() => setComposing(false)}
          onSend={async (text) => {
            try {
              if (attempt.current?.text !== text) {
                attempt.current = { text, questionId: uuidv4() };
              }
              const result = await sendRemote({
                environmentId: source.homeId,
                input: {
                  environmentId,
                  projectId: source.projectId,
                  coordinatorThreadId,
                  statusId: status.id,
                  text,
                  questionId: attempt.current.questionId,
                },
              });
              if (result._tag !== "Success") {
                if (isAtomCommandInterrupted(result))
                  throw new Error("The question was interrupted.");
                throw squashAtomCommandFailure(result);
              }
              return true;
            } catch (error) {
              Alert.alert(
                "Could not send the question",
                statusActionFailureMessage(error, source.machineLabel),
              );
              return false;
            }
          }}
        />
      ) : null}
    </>
  );
}
