# summary

Tear down every resource tracked in state for a manifest, in reverse dependency order.

# description

Destroys resources in the reverse of the topological apply order, refusing to remove any resource marked `protect: true` without an explicit override.

The normal destroy confirmation includes access-policy rules deleted with their parent policy. No separate cascade hash or review file is required. The command records the live rule inventory automatically and retains tracking until deletion is confirmed.

Activation targets use manual deletion. Destroy displays the target's record URL in the correct org and pauses without a timeout while you delete it in Salesforce. After you confirm, the command verifies absence, removes the target from the state JSON, and continues the remaining teardown in the same run. Declining confirmation retains tracking and stops. JSON and non-interactive runs report the manual action instead of prompting.

Data model object mapping deletion reads the live mapping, deletes its ObjectSourceTargetMap through Salesforce Metadata API, and confirms mapping absence before deleting the owning data stream. Failed or unconfirmed mapping removal retains tracking and blocks the stream deletion.

When Salesforce reports a resource as deleting, destroy polls for absence for up to ten minutes and prints a waiting update every 30 seconds. It sends no additional DELETE. Ambiguous outcomes retain the short polling window. If the deadline expires, tracking remains available for read-only reconciliation.

# flags.manifest.summary

Path to a manifest JSON file or a directory of manifest JSON files.

# flags.step.summary

Pause for confirmation after each stage.

# flags.auto-approve.summary

Skip the initial destroy confirmation. Manual activation target deletion still requires confirmation.

# examples

- Destroy everything a manifest declared:

  <%= config.bin %> <%= command.id %> -f asset-maintenance.json -o data360-prod

# info.notImplemented

`data360 destroy` is not yet implemented.
