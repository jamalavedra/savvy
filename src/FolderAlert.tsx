import { Alert, Button } from "./ui";
import type { ClientWorkspace } from "./types";

/** Says that Savvy still uses older documents, because its last scan of the folder failed. */
export default function FolderAlert({
  client,
  disabled,
  onRetry,
}: {
  client: ClientWorkspace;
  disabled: boolean;
  onRetry: () => void;
}) {
  if (client.indexStatus !== "failed") return null;
  return (
    <Alert variant="warning" className="prepare-card-alert">
      <p>
        Savvy could not read the {client.name} folder, so it has not picked up
        recent changes. {client.indexProblem} Fix this or unselect the document,
        then retry.
      </p>
      <Button disabled={disabled} onClick={onRetry}>
        Retry reading folder
      </Button>
    </Alert>
  );
}
