// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "KeyleafCore",
    platforms: [
        .macOS(.v14),
        .iOS(.v17),
    ],
    products: [
        .library(
            name: "KeyleafCore",
            targets: ["KeyleafCore"]
        ),
    ],
    targets: [
        .target(
            name: "KeyleafCore",
            linkerSettings: [
                .linkedLibrary("sqlite3"),
            ]
        ),
        .testTarget(
            name: "KeyleafCoreTests",
            dependencies: ["KeyleafCore"]
        ),
    ]
)
