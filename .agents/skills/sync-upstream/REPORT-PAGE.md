# Sync report page

After a completed sync, use the `nodstash` skill to publish one private page in the `t3code` project. Use a review when there are follow-up questions and a report otherwise. Send its URL with the chat report. Use the house style and write in English. The reader is the fork owner. They know the product but not the code.

The content comes from the feature notes the step 3 reviewers returned, plus the decisions, fixes, and follow-ups of this sync. Research a feature again only when its note is missing or unclear.

## Audience rules

- Explain behavior and consequences. Leave out commit hashes, refs, file paths, the checks that ran, and which agents did the work.
- Write each new feature as a paragraph that says where it is, what it does, and how it works. Add one concrete scenario that shows when it matters.
- Give a fix one line. Group small fixes.
- Keep incoming upstream features apart from repairs made during the merge. Claim a speedup only when a measurement supports it.
- Mark every feature as **on by default**, **needs a setting** (with the exact Settings path, for example _Settings → Labs → Read aloud_), or **off by fork policy**.

## Tabs

1. **Summary.** What changed, in a few tiles and sentences. Include a short "try these first" list.
2. **New features.** Group the features by area. Add a short performance note and the fixes at the end. Beside each feature that touches fork behavior, link to the matching fork decision or cite its number if deep links are unavailable.
3. **Settings to enable.** List every new capability that stays off until the user turns it on: the setting path, what it unlocks, and the client (desktop, web, or mobile). When nothing needs a setting, say so in one line. Keep this tab even when it is short.
4. **New apps or surfaces.** Give each new app or major surface (for example a new mobile client) its own tab: what it is, how the user gets it, and which fork features it lacks.
5. **Fork decisions.** Each decision this sync made that changes how the fork behaves: what upstream does now, what the fork does, and what the user will notice.
6. **Test & rollout.** A tracker of what the user should check by hand, with the risky or uncertain items first. Mention install order only when it matters. Otherwise, say in one line that the clients can update in any order.
7. **Follow-ups.** Give each open issue or improvement its own question with **Fix** and **Later** as choices. Use Nodstash’s built-in **Skip**, **Explain**, and comment controls. Give each item its impact, a recommendation, and the reason for it.

Leave out tabs 4 and 5 when they have no content.

## After publishing

When the user says they have answered, read the answers in Nodstash. Act on the chosen follow-ups as separate tasks. Record the outcome and follow the `nodstash` skill’s rules for closing the review.
