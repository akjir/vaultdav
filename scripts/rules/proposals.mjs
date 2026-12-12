/**
 * Proposal structure, metadata, and BOARD.md synchronization checks.
 */

import fs from "node:fs";
import path from "node:path";
import { toPosixPath } from "./utils.mjs";

const BOARD_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const BOARD_ID_REGEX = /^\d{3}$/;
const BOARD_LINK_REGEX = /^\[`?([^\]`]+)`?\]\(([^)\s]+)\)$/;
const BOARD_RELATIVE_PATH = ".agents/proposals/BOARD.md";
const BOARD_REQUIRED_SECTIONS = [
    "### Active Proposals",
    "### Completed Proposals"
];
const BOARD_SECTION_STATUSES = new Map([
    ["### Active Proposals", new Set(["Approved", "Draft"])],
    ["### Completed Proposals", new Set(["Implemented"])],
    ["### Rejected Proposals", new Set(["Rejected"])]
]);
const BOARD_TABLE_SEPARATOR_REGEX = /^\|(?:\s*:?-+:?\s*\|)+$/;
const PROPOSAL_DATE_REGEX = /^-\s+\*\*Date:\*\*\s*(\d{4}-\d{2}-\d{2})\s*$/;
const PROPOSAL_FILENAME_REGEX = /^(\d{3})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const PROPOSAL_REQUIRED_SECTIONS = [
    "## 1. Objective",
    "## 2. Technical Design",
    "## 3. Verification Plan",
    "## 4. Implementation Steps"
];
const PROPOSAL_SCOPE_REGEX = /^-\s+\*\*Scope:\*\*\s*\S+/;
const PROPOSAL_STATUS_REGEX =
    /^[-*]\s+\*\*Status:\*\*\s*(Draft|Approved|Implemented|Rejected)\s*$/;
const PROPOSAL_STATUS_VALUES = new Set([
    "Approved",
    "Draft",
    "Implemented",
    "Rejected"
]);

export function checkProposalHygiene(rootDir, files, errors) {
    const proposalsPrefix = ".agents/proposals/";
    const existingFiles = new Set();
    const proposals = new Map();
    let boardFilePath = null;

    for (const filePath of files) {
        const relativePath = toPosixPath(path.relative(rootDir, filePath));
        if (!relativePath.startsWith(proposalsPrefix)) {
            continue;
        }
        if (path.extname(filePath) !== ".md") {
            continue;
        }
        if (relativePath === BOARD_RELATIVE_PATH) {
            boardFilePath = filePath;
            continue;
        }
        const parsed = checkProposalFile(relativePath, filePath, errors);
        if (parsed === null) {
            continue;
        }
        existingFiles.add(parsed.fileName);
        if (parsed.status !== "") {
            proposals.set(parsed.fileName, parsed);
        }
    }

    if (boardFilePath === null) {
        if (existingFiles.size > 0) {
            errors.push(`${BOARD_RELATIVE_PATH}: missing proposal board file`);
        }
        return;
    }
    checkProposalBoard(boardFilePath, existingFiles, proposals, errors);
}

function checkProposalBoard(boardFilePath, existingFiles, proposals, errors) {
    const text = fs.readFileSync(boardFilePath, "utf8");
    const lines = text.split("\n");
    const foundSections = new Set();
    const state = {
        existingFiles,
        proposals,
        seenIds: new Set(),
        seenTargets: new Set()
    };
    let currentSection = "";

    for (let i = 0; i < lines.length; i += 1) {
        const trimmed = lines[i].trim();
        if (trimmed.startsWith("## ") || trimmed.startsWith("### ")) {
            if (BOARD_SECTION_STATUSES.has(trimmed)) {
                currentSection = trimmed;
                foundSections.add(trimmed);
            } else {
                currentSection = "";
            }
            continue;
        }
        if (currentSection === "" || !trimmed.startsWith("|")) {
            continue;
        }
        if (BOARD_TABLE_SEPARATOR_REGEX.test(trimmed)) {
            continue;
        }
        const cells = parseBoardRowCells(trimmed);
        if (cells === null) {
            errors.push(
                `${BOARD_RELATIVE_PATH}:${i + 1}: malformed proposal board table row`
            );
            continue;
        }
        if (cells[0] === "ID" && cells[4] === "Specification") {
            continue;
        }
        checkProposalBoardRow(i + 1, currentSection, cells, state, errors);
    }

    for (const section of BOARD_REQUIRED_SECTIONS) {
        if (!foundSections.has(section)) {
            errors.push(
                `${BOARD_RELATIVE_PATH}: missing required section '${section}'`
            );
        }
    }

    for (const fileName of existingFiles) {
        if (!state.seenTargets.has(fileName)) {
            errors.push(
                `.agents/proposals/${fileName}: missing from ${BOARD_RELATIVE_PATH}`
            );
        }
    }
}

function checkProposalBoardRow(lineNumber, sectionHeading, cells, state, errors) {
    const id = stripWrappingBackticks(cells[0]);
    const title = cells[1];
    const date = stripWrappingBackticks(cells[2]);
    const status = stripWrappingBackticks(cells[3]);
    const specCell = cells[4];

    if (!BOARD_ID_REGEX.test(id)) {
        errors.push(`${BOARD_RELATIVE_PATH}:${lineNumber}: invalid proposal ID '${id}'`);
    }
    if (title === "") {
        errors.push(`${BOARD_RELATIVE_PATH}:${lineNumber}: missing proposal title`);
    }
    if (!BOARD_DATE_REGEX.test(date)) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: invalid proposal date '${date}' (expected YYYY-MM-DD)`
        );
    }
    const allowedStatuses = BOARD_SECTION_STATUSES.get(sectionHeading);
    if (!PROPOSAL_STATUS_VALUES.has(status)) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: invalid proposal status '${status}'`
        );
    } else if (allowedStatuses !== undefined && !allowedStatuses.has(status)) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: status '${status}' does not belong under '${sectionHeading}'`
        );
    }

    const linkMatch = BOARD_LINK_REGEX.exec(specCell);
    if (linkMatch === null) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: invalid specification link '${specCell}'`
        );
        return;
    }

    const target = linkMatch[2];
    const targetMatch = PROPOSAL_FILENAME_REGEX.exec(target);
    if (targetMatch === null) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: invalid proposal link target '${target}'`
        );
        return;
    }
    if (BOARD_ID_REGEX.test(id) && targetMatch[1] !== id) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: proposal ID '${id}' does not match target file ID '${targetMatch[1]}'`
        );
    }
    if (
        state.seenTargets.has(target) ||
        (BOARD_ID_REGEX.test(id) && state.seenIds.has(id))
    ) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: duplicate proposal entry '${target}' (ID '${id}')`
        );
        return;
    }
    state.seenTargets.add(target);
    if (BOARD_ID_REGEX.test(id)) {
        state.seenIds.add(id);
    }

    if (!state.existingFiles.has(target)) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: target '${target}' does not exist in .agents/proposals/`
        );
        return;
    }

    const proposal = state.proposals.get(target);
    if (proposal === undefined) {
        return;
    }
    if (PROPOSAL_STATUS_VALUES.has(status) && proposal.status !== status) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: status mismatch for '${target}' (board: '${status}', proposal: '${proposal.status}')`
        );
    }
    if (BOARD_DATE_REGEX.test(date) && proposal.date !== "" && proposal.date !== date) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: date mismatch for '${target}' (board: '${date}', proposal: '${proposal.date}')`
        );
    }
}

function checkProposalFile(relativePath, filePath, errors) {
    const relativeName = relativePath.slice(".agents/proposals/".length);
    const fileMatch = PROPOSAL_FILENAME_REGEX.exec(relativeName);
    if (fileMatch === null) {
        errors.push(
            `${relativePath}: invalid proposal filename (expected NNN-short-kebab-title.md)`
        );
        return null;
    }
    const fileName = relativeName;
    const text = fs.readFileSync(filePath, "utf8");
    const lines = text.split("\n");
    const headerLines = lines.slice(0, 12);
    let status = "";
    let date = "";
    let hasScope = false;

    for (const line of headerLines) {
        const statusMatch = PROPOSAL_STATUS_REGEX.exec(line);
        if (statusMatch !== null && status === "") {
            status = statusMatch[1];
        }
        const dateMatch = PROPOSAL_DATE_REGEX.exec(line);
        if (dateMatch !== null && date === "") {
            date = dateMatch[1];
        }
        if (PROPOSAL_SCOPE_REGEX.test(line)) {
            hasScope = true;
        }
    }

    if (status === "") {
        errors.push(
            `${relativePath}: missing valid Status header (Draft | Approved | Implemented | Rejected)`
        );
        return { date, fileName, id: fileMatch[1], status };
    }
    if (status !== "Draft") {
        return { date, fileName, id: fileMatch[1], status };
    }
    if (date === "") {
        errors.push(`${relativePath}: Draft proposal missing '- **Date:** YYYY-MM-DD' header`);
    }
    if (!hasScope) {
        errors.push(`${relativePath}: Draft proposal missing '- **Scope:** ...' header`);
    }
    for (const heading of PROPOSAL_REQUIRED_SECTIONS) {
        if (!lines.includes(heading)) {
            errors.push(`${relativePath}: Draft proposal missing required section '${heading}'`);
        }
    }
    return { date, fileName, id: fileMatch[1], status };
}

function parseBoardRowCells(trimmedLine) {
    if (!trimmedLine.startsWith("|") || !trimmedLine.endsWith("|")) {
        return null;
    }
    const inner = trimmedLine.slice(1, -1);
    const cells = inner.split("|").map((cell) => cell.trim());
    if (cells.length !== 5) {
        return null;
    }
    return cells;
}

function stripWrappingBackticks(value) {
    if (value.length >= 2 && value.startsWith("`") && value.endsWith("`")) {
        return value.slice(1, -1).trim();
    }
    return value;
}
