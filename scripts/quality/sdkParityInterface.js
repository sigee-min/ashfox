"use strict";

/**
 * Owner-scoped public interface verification for emitted runtime SDKs.
 *
 * Unlike whole-corpus regex matching, each required cross-engine method is
 * verified against its declared public owner (`AshfoxWorldHandle`,
 * `AshfoxActor` / `AshfoxAssetActor`) in the emitted host files:
 *
 * - Three.js (`.ts`): parsed with the TypeScript AST. Requires an exported
 *   class `<owner>` with a public method, or an exported interface `<owner>`
 *   declaring the method paired with a returned `<owner>` object literal whose
 *   top-level properties implement the method. Non-exported types, unrelated
 *   objects, and non-returned handles are rejected.
 * - Godot (`.gd`): indentation-scoped class scan per emitted file. Methods
 *   must be direct public (`func` without leading `_`) members of a top-level
 *   `class_name <owner>` or a public inner `class <owner>:` inside a public
 *   `class_name` script.
 * - Unity (`.cs`): brace-and-modifier-scoped scan per emitted file. Methods
 *   must be direct `public` members of a `public` `<owner>` type whose
 *   enclosing types (if any) are also `public`.
 */

const ts = require("typescript");

const REQUIRED_INTERFACE_METHODS = Object.freeze({
  three: Object.freeze([
    Object.freeze({ owner: "AshfoxWorldHandle", method: "setTimeStage" }),
    Object.freeze({ owner: "AshfoxWorldHandle", method: "setWeather" }),
    Object.freeze({ owner: "AshfoxWorldHandle", method: "setWetness" }),
    Object.freeze({ owner: "AshfoxActor", method: "equip" }),
    Object.freeze({ owner: "AshfoxActor", method: "setDamageState" }),
  ]),
  godot: Object.freeze([
    Object.freeze({ owner: "AshfoxWorldHandle", method: "set_time_stage" }),
    Object.freeze({ owner: "AshfoxWorldHandle", method: "set_weather" }),
    Object.freeze({ owner: "AshfoxWorldHandle", method: "set_wetness" }),
    Object.freeze({ owner: "AshfoxActor", method: "equip" }),
    Object.freeze({ owner: "AshfoxActor", method: "set_damage_state" }),
  ]),
  unity: Object.freeze([
    Object.freeze({ owner: "AshfoxWorldHandle", method: "SetTimeStage" }),
    Object.freeze({ owner: "AshfoxWorldHandle", method: "SetWeather" }),
    Object.freeze({ owner: "AshfoxWorldHandle", method: "SetWetness" }),
    Object.freeze({ owner: "AshfoxAssetActor", method: "Equip" }),
    Object.freeze({ owner: "AshfoxAssetActor", method: "SetDamageState" }),
  ]),
});

const hasModifier = (node, kind) =>
  Boolean(node.modifiers?.some((modifier) => modifier.kind === kind));

const unwrapExpression = (expr) => {
  let current = expr;
  while (current) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current) || ts.isSatisfiesExpression(current))
      current = current.expression;
    else break;
  }
  return current;
};

const typeReferenceName = (typeNode) => {
  if (!typeNode) return null;
  if (ts.isTypeReferenceNode(typeNode)) {
    const name = ts.isIdentifier(typeNode.typeName)
      ? typeNode.typeName.text
      : null;
    if (name === "Promise" && typeNode.typeArguments?.length === 1) {
      return typeReferenceName(typeNode.typeArguments[0]);
    }
    return name;
  }
  return null;
};

const expressionTargetType = (expr) => {
  let current = expr;
  while (current) {
    if (ts.isParenthesizedExpression(current)) {
      current = current.expression;
    } else if (
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current)
    ) {
      return typeReferenceName(current.type);
    } else {
      break;
    }
  }
  return null;
};

const propertyKeyName = (nameNode) => {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode))
    return nameNode.text;
  return null;
};

const objectLiteralHasMethod = (obj, method) =>
  obj.properties.some((prop) => {
    if (ts.isMethodDeclaration(prop))
      return propertyKeyName(prop.name) === method;
    if (ts.isShorthandPropertyAssignment(prop))
      return prop.name.text === method;
    if (ts.isPropertyAssignment(prop)) {
      if (propertyKeyName(prop.name) !== method) return false;
      const init = unwrapExpression(prop.initializer);
      return Boolean(
        init &&
        (ts.isArrowFunction(init) ||
          ts.isFunctionExpression(init) ||
          ts.isIdentifier(init) ||
          ts.isPropertyAccessExpression(init)),
      );
    }
    return false;
  });

const collectReturnedHandlesInFunction = (fn, owner, returned) => {
  if (!fn.body) return;
  const fnReturnOwner = typeReferenceName(fn.type);
  if (!ts.isBlock(fn.body)) {
    const target = expressionTargetType(fn.body) ?? fnReturnOwner;
    const unwrapped = unwrapExpression(fn.body);
    if (
      target === owner &&
      unwrapped &&
      ts.isObjectLiteralExpression(unwrapped)
    ) {
      returned.push(unwrapped);
    }
    return;
  }
  const locals = new Map();
  const scan = (node) => {
    if (node !== fn && ts.isFunctionLike(node)) return;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const target =
        typeReferenceName(node.type) ?? expressionTargetType(node.initializer);
      const unwrapped = unwrapExpression(node.initializer);
      if (
        target === owner &&
        unwrapped &&
        ts.isObjectLiteralExpression(unwrapped)
      ) {
        locals.set(node.name.text, unwrapped);
      }
    }
    if (ts.isReturnStatement(node) && node.expression) {
      const expr = node.expression;
      const unwrapped = unwrapExpression(expr);
      if (unwrapped && ts.isObjectLiteralExpression(unwrapped)) {
        const target = expressionTargetType(expr) ?? fnReturnOwner;
        if (target === owner) returned.push(unwrapped);
      } else if (
        unwrapped &&
        ts.isIdentifier(unwrapped) &&
        locals.has(unwrapped.text)
      ) {
        returned.push(locals.get(unwrapped.text));
      }
    }
    ts.forEachChild(node, scan);
  };
  scan(fn.body);
};

const threeHasPublicMethod = (files, owner, method) => {
  let exportedInterfaceHasMethod = false;
  const returnedHandles = [];

  for (const file of files) {
    if (!file.fileName.endsWith(".ts")) continue;
    const sf = ts.createSourceFile(
      file.fileName,
      file.content,
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node) => {
      if (
        ts.isClassDeclaration(node) &&
        node.name?.text === owner &&
        hasModifier(node, ts.SyntaxKind.ExportKeyword)
      ) {
        const hasPublic = node.members.some((member) => {
          if (
            !ts.isMethodDeclaration(member) &&
            !(ts.isPropertyDeclaration(member) && member.initializer)
          ) {
            return false;
          }
          if (
            hasModifier(member, ts.SyntaxKind.PrivateKeyword) ||
            hasModifier(member, ts.SyntaxKind.ProtectedKeyword) ||
            ts.isPrivateIdentifier(member.name)
          ) {
            return false;
          }
          return propertyKeyName(member.name) === method;
        });
        if (hasPublic) {
          exportedInterfaceHasMethod = true;
          returnedHandles.push(null); // Sentinel: exported class implements method directly.
        }
      }
      if (
        ts.isInterfaceDeclaration(node) &&
        node.name.text === owner &&
        hasModifier(node, ts.SyntaxKind.ExportKeyword)
      ) {
        const declares = node.members.some((member) => {
          if (ts.isMethodSignature(member))
            return propertyKeyName(member.name) === method;
          if (
            ts.isPropertySignature(member) &&
            member.type &&
            ts.isFunctionTypeNode(member.type)
          ) {
            return propertyKeyName(member.name) === method;
          }
          return false;
        });
        if (declares) exportedInterfaceHasMethod = true;
      }
      if (ts.isFunctionLike(node)) {
        collectReturnedHandlesInFunction(node, owner, returnedHandles);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  if (!exportedInterfaceHasMethod || returnedHandles.length === 0) return false;
  return returnedHandles.every(
    (handle) => handle === null || objectLiteralHasMethod(handle, method),
  );
};

const godotHasPublicMethod = (files, owner, method) => {
  if (method.startsWith("_")) return false;
  for (const file of files) {
    if (!file.fileName.endsWith(".gd")) continue;
    const lines = file.code.split("\n");
    let topClass = null;
    for (const line of lines) {
      if (/^[ \t]/.test(line)) continue;
      const match = /^class_name\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(line);
      if (match) {
        topClass = match[1];
        break;
      }
    }
    const stack = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const indent = line.length - line.trimStart().length;
      while (stack.length > 0 && indent <= stack[stack.length - 1].headerIndent)
        stack.pop();
      if (stack.length > 0 && stack[stack.length - 1].memberIndent === null) {
        stack[stack.length - 1].memberIndent = indent;
      }
      const classMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b.*:\s*$/.exec(
        trimmed,
      );
      if (classMatch) {
        const parentPublic =
          stack.length === 0
            ? Boolean(topClass && !topClass.startsWith("_"))
            : stack[stack.length - 1].isPublic;
        const name = classMatch[1];
        stack.push({
          name,
          headerIndent: indent,
          memberIndent: null,
          isPublic: parentPublic && !name.startsWith("_"),
        });
        continue;
      }
      const funcMatch =
        /^(?:static\s+)?func\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
      if (!funcMatch || funcMatch[1] !== method) continue;
      if (stack.length === 0) {
        if (indent === 0 && topClass === owner && !topClass.startsWith("_"))
          return true;
      } else {
        const current = stack[stack.length - 1];
        if (
          current.isPublic &&
          current.name === owner &&
          indent === current.memberIndent
        ) {
          return true;
        }
      }
    }
  }
  return false;
};

const stripCSharpAttributes = (text) => {
  let s = text.trimStart();
  while (s.startsWith("[")) {
    let depth = 0;
    let i = 0;
    for (; i < s.length; i += 1) {
      if (s[i] === "[") depth += 1;
      else if (s[i] === "]") {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
    }
    if (depth !== 0) break;
    s = s.slice(i).trimStart();
  }
  return s;
};

const CSHARP_TYPE_DECL =
  /^((?:(?:public|internal|private|protected|file|static|sealed|abstract|partial|readonly|unsafe|new|ref)\s+)*)(?:class|struct|interface|record)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;

const CSHARP_PUBLIC_METHOD_HEAD =
  /^((?:(?:public|static|virtual|override|async|sealed|new|unsafe|extern|partial)\s+)+)([A-Za-z_][A-Za-z0-9_.<>,\s[\]?]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>{};=()]+>)?\s*\(/;

const csharpHeaderMatchesPublicMethod = (rawHeader, method, requireArrow) => {
  const header = stripCSharpAttributes(rawHeader);
  const parenIdx = header.indexOf("(");
  if (parenIdx < 0) return false;
  const beforeParen = header.slice(0, parenIdx + 1);
  if (beforeParen.includes("=")) return false;
  const match = CSHARP_PUBLIC_METHOD_HEAD.exec(beforeParen);
  if (!match) return false;
  const modifiers = match[1].trim().split(/\s+/);
  if (!modifiers.includes("public")) return false;
  if (match[3] !== method) return false;
  if (requireArrow) {
    const afterParen = header.slice(parenIdx);
    return afterParen.includes("=>");
  }
  return true;
};

const unityHasPublicMethod = (files, owner, method) => {
  for (const file of files) {
    if (!file.fileName.endsWith(".cs")) continue;
    const code = file.code;
    const stack = [];
    let segmentStart = 0;
    for (let i = 0; i < code.length; i += 1) {
      const c = code[i];
      if (c === "{") {
        const rawHeader = code.slice(segmentStart, i);
        const header = stripCSharpAttributes(rawHeader);
        const current = stack.length > 0 ? stack[stack.length - 1] : null;
        if (/^namespace\b/.test(header)) {
          stack.push({ kind: "namespace" });
        } else {
          const typeMatch = CSHARP_TYPE_DECL.exec(header);
          if (typeMatch) {
            const modifiers = typeMatch[1].trim()
              ? typeMatch[1].trim().split(/\s+/)
              : [];
            const enclosingPublic = stack.every(
              (frame) => frame.kind !== "type" || frame.isPublic,
            );
            const isPublic =
              enclosingPublic &&
              modifiers.includes("public") &&
              !modifiers.includes("private") &&
              !modifiers.includes("internal") &&
              !modifiers.includes("protected") &&
              !modifiers.includes("file");
            stack.push({ kind: "type", name: typeMatch[2], isPublic });
          } else {
            if (
              current?.kind === "type" &&
              current.isPublic &&
              current.name === owner &&
              csharpHeaderMatchesPublicMethod(rawHeader, method, false)
            ) {
              return true;
            }
            stack.push({ kind: "block" });
          }
        }
        segmentStart = i + 1;
      } else if (c === ";") {
        const current = stack.length > 0 ? stack[stack.length - 1] : null;
        if (
          current?.kind === "type" &&
          current.isPublic &&
          current.name === owner &&
          csharpHeaderMatchesPublicMethod(
            code.slice(segmentStart, i),
            method,
            true,
          )
        ) {
          return true;
        }
        segmentStart = i + 1;
      } else if (c === "}") {
        if (stack.length > 0) stack.pop();
        segmentStart = i + 1;
      }
    }
  }
  return false;
};

const emittedOwnerHasPublicMethod = (engine, files, owner, method) => {
  if (engine === "three") return threeHasPublicMethod(files, owner, method);
  if (engine === "godot") return godotHasPublicMethod(files, owner, method);
  if (engine === "unity") return unityHasPublicMethod(files, owner, method);
  return false;
};

const checkInterfaceMethods = ({
  emittedFiles,
  requiredInterface,
  adoption,
  adoptionPath,
  pendingSet,
}) => {
  const errors = [];
  let pending = 0;
  for (const [engine, entries] of Object.entries(requiredInterface)) {
    const files = emittedFiles[engine] ?? [];
    const staged = pendingSet(adoption, engine, "interface");
    for (const { owner, method } of entries) {
      const present = emittedOwnerHasPublicMethod(engine, files, owner, method);
      if (present && staged.has(method)) {
        errors.push(
          `${adoptionPath}: ${engine}.interface '${method}' is adopted; remove it from pending`,
        );
      } else if (!present && !staged.has(method)) {
        errors.push(
          `${engine}: required cross-engine interface method '${owner}.${method}' is missing from emitted SDK`,
        );
      } else if (!present) {
        pending += 1;
      }
    }
  }
  return { errors, pending };
};

module.exports = Object.freeze({
  REQUIRED_INTERFACE_METHODS,
  checkInterfaceMethods,
  emittedOwnerHasPublicMethod,
});
