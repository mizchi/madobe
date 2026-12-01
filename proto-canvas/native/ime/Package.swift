// swift-tools-version: 6.1
import PackageDescription

let package = Package(
    name: "MadobeIME",
    platforms: [.macOS(.v13)],
    dependencies: [
        .package(url: "https://github.com/azooKey/AzooKeyKanaKanjiConverter", exact: "0.11.2")
    ],
    targets: [
        .executableTarget(name: "madobe-ime", dependencies: [
            .product(name: "KanaKanjiConverterModuleWithDefaultDictionary", package: "AzooKeyKanaKanjiConverter")
        ])
    ]
)
