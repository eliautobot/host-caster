// Your devices sheets that live above every screen (mounted once in the app shell): the approval prompt for a new
// device, and the recovery key shown once.
import { ApprovalPrompt } from './ApprovalPrompt';
import { RecoveryKeySheet } from './RecoveryKeySheet';

export function DevicesLayer() {
  return (
    <>
      <ApprovalPrompt />
      <RecoveryKeySheet />
    </>
  );
}
