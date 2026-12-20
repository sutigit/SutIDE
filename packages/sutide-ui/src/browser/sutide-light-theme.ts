// *****************************************************************************
// SutIDE Light: an airy, Apple-inspired light theme.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export const SUTIDE_LIGHT_THEME_ID = 'sutide-light';

const canvas = '#f5f5f7';
const card = '#ffffff';
const text = '#1d1d1f';
const secondary = '#6e6e73';
const tertiary = '#a1a1a6';
const accent = '#0071e3';
const hairline = '#0000000f';
const hover = '#0000000a';
const pressed = '#00000012';

export const sutideLightThemeJson = {
    $schema: 'vscode://schemas/color-theme',
    name: 'SutIDE Light',
    include: './light_plus.json',
    // Xcode-inspired syntax colors
    tokenColors: [
        { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: '#8a8a8e', fontStyle: 'italic' } },
        { scope: ['keyword', 'storage', 'storage.type', 'storage.modifier', 'keyword.control', 'keyword.operator.new', 'keyword.operator.expression', 'variable.language', 'constant.language'], settings: { foreground: '#ad3da4', fontStyle: '' } },
        { scope: ['string', 'string.quoted', 'string.template', 'punctuation.definition.string'], settings: { foreground: '#d12f1b' } },
        { scope: ['constant.numeric', 'constant.character'], settings: { foreground: '#272ad8' } },
        { scope: ['entity.name.type', 'entity.name.class', 'support.type', 'support.class', 'entity.other.inherited-class'], settings: { foreground: '#3e8087' } },
        { scope: ['entity.name.function', 'support.function', 'meta.function-call'], settings: { foreground: '#326d74' } },
        { scope: ['variable', 'variable.other', 'variable.parameter', 'meta.object-literal.key'], settings: { foreground: '#1d1d1f' } },
        { scope: ['variable.other.constant', 'variable.other.enummember'], settings: { foreground: '#3900a0' } },
        { scope: ['support.type.property-name', 'entity.other.attribute-name'], settings: { foreground: '#3900a0' } },
        { scope: ['entity.name.tag'], settings: { foreground: '#ad3da4' } },
        { scope: ['punctuation', 'meta.brace'], settings: { foreground: '#1d1d1f' } }
    ],
    colors: {
        'foreground': text,
        'descriptionForeground': secondary,
        'disabledForeground': tertiary,
        'errorForeground': '#ff3b30',
        'focusBorder': '#0071e359',
        'contrastBorder': '#00000000',
        'widget.shadow': '#0000001a',
        'widget.border': hairline,
        'selection.background': '#0071e333',
        'icon.foreground': secondary,
        'sash.hoverBorder': '#0071e366',
        'textLink.foreground': accent,
        'textLink.activeForeground': '#0077ed',

        // Window chrome
        'titleBar.activeBackground': canvas,
        'titleBar.inactiveBackground': canvas,
        'titleBar.activeForeground': text,
        'titleBar.border': '#00000000',
        'menubar.selectionBackground': pressed,
        'menubar.selectionForeground': text,
        'menu.background': '#fffffff5',
        'menu.foreground': text,
        'menu.selectionBackground': accent,
        'menu.selectionForeground': '#ffffff',
        'menu.separatorBackground': hairline,
        'menu.border': hairline,

        // Activity bar (left icon rail)
        'activityBar.background': canvas,
        'activityBar.foreground': text,
        'activityBar.inactiveForeground': tertiary,
        'activityBar.activeBorder': '#00000000',
        'activityBar.activeBackground': '#00000000',
        'activityBar.border': '#00000000',
        'activityBarBadge.background': accent,
        'activityBarBadge.foreground': '#ffffff',

        // Side bar
        'sideBar.background': canvas,
        'sideBar.foreground': text,
        'sideBar.border': '#00000000',
        'sideBarTitle.foreground': secondary,
        'sideBarSectionHeader.background': '#00000000',
        'sideBarSectionHeader.foreground': secondary,
        'sideBarSectionHeader.border': '#00000000',

        // Lists and trees
        'list.activeSelectionBackground': '#0071e31f',
        'list.activeSelectionForeground': text,
        'list.activeSelectionIconForeground': accent,
        'list.inactiveSelectionBackground': pressed,
        'list.inactiveSelectionForeground': text,
        'list.focusBackground': '#0071e314',
        'list.focusOutline': '#00000000',
        'list.focusAndSelectionOutline': '#00000000',
        'list.hoverBackground': hover,
        'list.highlightForeground': accent,
        'tree.indentGuidesStroke': '#0000001a',

        // Editor groups and tabs
        'editorGroupHeader.tabsBackground': canvas,
        'editorGroupHeader.tabsBorder': '#00000000',
        'editorGroupHeader.noTabsBackground': canvas,
        'editorGroup.border': '#00000000',
        'editorGroup.emptyBackground': canvas,
        'tab.activeBackground': card,
        'tab.unfocusedActiveBackground': card,
        'tab.inactiveBackground': '#00000000',
        'tab.hoverBackground': hover,
        'tab.unfocusedHoverBackground': hover,
        'tab.activeForeground': text,
        'tab.inactiveForeground': secondary,
        'tab.unfocusedActiveForeground': text,
        'tab.unfocusedInactiveForeground': secondary,
        'tab.border': '#00000000',
        'tab.activeBorder': '#00000000',
        'tab.activeBorderTop': '#00000000',
        'tab.unfocusedActiveBorder': '#00000000',
        'tab.unfocusedActiveBorderTop': '#00000000',
        'tab.hoverBorder': '#00000000',

        // Editor
        'editor.background': card,
        'editor.foreground': text,
        'editorGutter.background': card,
        'editor.lineHighlightBackground': '#00000006',
        'editor.lineHighlightBorder': '#00000000',
        'editorLineNumber.foreground': '#c7c7cc',
        'editorLineNumber.activeForeground': secondary,
        'editor.selectionBackground': '#0071e329',
        'editor.inactiveSelectionBackground': '#0071e317',
        'editorCursor.foreground': accent,
        'editorIndentGuide.background1': '#0000000d',
        'editorIndentGuide.activeBackground1': '#00000026',
        'editorWidget.background': card,
        'editorWidget.border': hairline,
        'editorSuggestWidget.background': card,
        'editorSuggestWidget.border': hairline,
        'editorSuggestWidget.selectedBackground': '#0071e31f',
        'editorHoverWidget.background': card,
        'editorHoverWidget.border': hairline,
        'breadcrumb.foreground': secondary,
        'breadcrumb.background': card,

        // Panel (terminal, problems, output)
        'panel.background': card,
        'panel.border': '#00000000',
        'panelTitle.activeForeground': text,
        'panelTitle.inactiveForeground': secondary,
        'panelTitle.activeBorder': accent,
        'terminal.background': card,
        'terminal.foreground': text,

        // Status bar
        'statusBar.background': canvas,
        'statusBar.foreground': secondary,
        'statusBar.border': '#00000000',
        'statusBar.noFolderBackground': canvas,
        'statusBar.noFolderForeground': secondary,
        'statusBar.debuggingBackground': '#ff9f0a',
        'statusBar.debuggingForeground': '#ffffff',
        'statusBarItem.hoverBackground': pressed,
        'statusBarItem.activeBackground': '#0000001a',
        'statusBarItem.remoteBackground': canvas,
        'statusBarItem.remoteForeground': secondary,

        // Controls
        'button.background': accent,
        'button.foreground': '#ffffff',
        'button.hoverBackground': '#0077ed',
        'button.secondaryBackground': '#e8e8ed',
        'button.secondaryForeground': text,
        'button.secondaryHoverBackground': '#dcdce1',
        'button.border': '#00000000',
        'input.background': card,
        'input.foreground': text,
        'input.border': '#d2d2d7',
        'input.placeholderForeground': tertiary,
        'inputOption.activeBorder': accent,
        'dropdown.background': card,
        'dropdown.border': '#d2d2d7',
        'checkbox.background': card,
        'checkbox.border': '#d2d2d7',
        'badge.background': '#e8e8ed',
        'badge.foreground': text,
        'progressBar.background': accent,

        // Quick input, notifications
        'quickInput.background': '#fffffff7',
        'quickInput.foreground': text,
        'quickInputList.focusBackground': '#0071e31f',
        'quickInputList.focusForeground': text,
        'pickerGroup.border': hairline,
        'pickerGroup.foreground': secondary,
        'notifications.background': card,
        'notifications.foreground': text,
        'notifications.border': hairline,
        'notificationCenterHeader.background': card,
        'notificationToast.border': hairline,

        // Scrollbars
        'scrollbar.shadow': '#00000000',
        'scrollbarSlider.background': '#0000001f',
        'scrollbarSlider.hoverBackground': '#00000033',
        'scrollbarSlider.activeBackground': '#00000047',

        'welcomePage.background': card
    }
};
