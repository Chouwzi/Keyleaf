// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AudioTapBridge",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "AudioTapBridge",
            type: .static,
            targets: ["AudioTapBridge"]
        ),
    ],
    targets: [
        .target(
            name: "AudioTapBridge",
            exclude: ["include"],
            linkerSettings: [
                .linkedFramework("CoreAudio", .when(platforms: [.macOS])),
                .linkedFramework("AudioToolbox", .when(platforms: [.macOS])),
            ]
        ),
        .testTarget(
            name: "AudioTapBridgeTests",
            dependencies: ["AudioTapBridge"]
        ),
    ]
)
