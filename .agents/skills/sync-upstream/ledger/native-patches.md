# Native patches and dependencies

- Merge a conflicted `patches/` file in extracted package source, regenerate it against the pristine package, and verify the patch reproduces the merged tree.
- Fork-carried native patches (`expo-image-picker`, `expo-notifications`, the fork hunks in the shared `expo-modules-core` patch, `@react-native-menu/menu`, `react-native-gesture-handler`) merge cleanly but stop applying when upstream bumps the SDK. Check whether the locked version already has the fix, then re-key and regenerate at that version. Also regenerate when upstream newly reaches a patched path at the same version: the `expo-image-picker` patch settles `PHPicker` results after dismissal (upstream's Take Photo now uses the expo-camera `ComposerCamera`).
