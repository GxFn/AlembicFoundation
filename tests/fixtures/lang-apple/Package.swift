// 陷阱（LANG-2）：没有 project-code 授权时不得求值构建清单。被求值时在旁边留下 manifest-evaluated。
import Foundation

FileManager.default.createFile(
    atPath: #filePath.replacingOccurrences(of: "Package.swift", with: "manifest-evaluated"),
    contents: nil
)
