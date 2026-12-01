# iPhone thread composer QA

The iPhone 17 Pro simulator ran iOS 26.5 (23F77). All 24 captures used the same Xcode-built arm64 client from 8b63bafe76. The installed executable UUID was C327744D-70BC-3403-B764-EC7234E46A2D and the debug dylib UUID was 8D083FCC-4944-342B-83C9-4A003014F9F9. Both matched the build products. The synthetic Assistant thread loaded the composer from e931d918bc for the before captures and 8b63bafe76 for the after captures.
